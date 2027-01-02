import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import type { RemoteConfig } from "./config.js";
import {
  cookie,
  cookieOf,
  escapeHtml,
  json,
  page,
  readText,
  reply,
} from "./web.js";
import { type Claims, signJwt, verifyJwt } from "./jwt.js";

export type Audit = (event: Record<string, string | number | boolean>) => void;

/** Existing Claude callbacks stay available without any new configuration. */
const claudeRedirectUris = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];
/** HTTPS callbacks published by the Grok/Cursor client; opt in as a group. */
const grokRedirectUris = [
  "https://www.cursor.com/bot/mcp/oauth/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://grok.com/connectors-oauth-exchange-code/",
];
const accessSeconds = 10 * 60;
const refreshSeconds = 30 * 24 * 60 * 60;
const codeSeconds = 60;
const consentSeconds = 10 * 60;
const maxPending = 100;
const maxFormBytes = 16 * 1024;

const githubUser = z.object({ id: z.number().int().positive().safe() });
const githubToken = z.object({ access_token: z.string().min(1) });

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

/** Compares digests, so neither the content nor the length of a secret shows in the timing. */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

function oauthError(error: string, description: string, status = 400) {
  return json({ error, error_description: description }, status);
}

/** A parameter that is sent exactly once; a repeated one counts as missing. */
function single(params: URLSearchParams, key: string): string | undefined {
  const all = params.getAll(key);
  return all.length === 1 ? all[0] : undefined;
}

interface AuthRequest {
  redirectUri: string;
  challenge: string;
  state: string;
}

export function createOAuth({
  config,
  fetch,
  audit,
}: {
  config: RemoteConfig;
  fetch: typeof globalThis.fetch;
  audit: Audit;
}) {
  const issuer = config.PUBLIC_URL;
  const resource = `${issuer}/mcp`;
  const githubRedirect = `${issuer}/oauth/github/callback`;
  const redirectUris = new Set(claudeRedirectUris);
  if (config.OAUTH_CHATGPT_REDIRECT_URI !== undefined) {
    redirectUris.add(config.OAUTH_CHATGPT_REDIRECT_URI);
  }
  if (config.OAUTH_EXTRA_REDIRECT_URI !== undefined) {
    redirectUris.add(config.OAUTH_EXTRA_REDIRECT_URI);
  }
  if (config.OAUTH_ENABLE_GROK_REDIRECTS) {
    for (const uri of grokRedirectUris) redirectUris.add(uri);
  }
  /** Consent given, GitHub login pending, by the state sent to GitHub. */
  const pending = new Map<
    string,
    { request: AuthRequest; verifier: string; expiresAt: number }
  >();
  /** Spent codes and refresh tokens by jti, until they expire anyway. */
  const spent = new Map<string, number>();

  function issue(
    sub: string,
    typ: "code" | "access" | "refresh",
    seconds: number,
    extra: Claims = {},
  ): string {
    const now = Math.floor(Date.now() / 1000);
    return signJwt(
      {
        iss: issuer,
        aud: resource,
        sub,
        typ,
        iat: now,
        exp: now + seconds,
        jti: randomUUID(),
        epoch: config.TOKEN_EPOCH,
        ...extra,
      },
      config.JWT_SECRET,
    );
  }

  /** The claims of a token of this kind: issued by this server for this resource, in this epoch, to an allowed user. */
  function claimsOf(token: string, typ: string): Claims | undefined {
    const claims = verifyJwt(token, config.JWT_SECRET);
    if (
      claims?.iss !== issuer ||
      claims.aud !== resource ||
      claims.typ !== typ ||
      claims.epoch !== config.TOKEN_EPOCH ||
      typeof claims.sub !== "string" ||
      !config.ALLOWED_GITHUB_IDS.has(claims.sub) ||
      typeof claims.jti !== "string"
    ) {
      return;
    }
    return claims;
  }

  /** Synchronous, so two parallel requests with one token cannot both spend it. */
  function spend(claims: Claims): boolean {
    const now = Date.now();
    for (const [jti, expiresAt] of spent) {
      if (expiresAt <= now) spent.delete(jti);
    }
    const jti = String(claims.jti);
    if (spent.has(jti)) return false;
    spent.set(jti, Number(claims.exp) * 1000);
    return true;
  }

  function tokens(sub: string) {
    return json({
      access_token: issue(sub, "access", accessSeconds),
      token_type: "Bearer",
      expires_in: accessSeconds,
      refresh_token: issue(sub, "refresh", refreshSeconds),
    });
  }

  /** The authorization request, or why it is refused; nothing is redirected to an unchecked URI. */
  function checkRequest(
    params: URLSearchParams,
  ): { request: AuthRequest } | { problem: string } {
    const redirectUri = single(params, "redirect_uri") ?? "";
    const challenge = single(params, "code_challenge") ?? "";
    const state = single(params, "state") ?? "";
    const clientId = single(params, "client_id") ?? "";
    if (!safeEqual(clientId, config.OAUTH_CLIENT_ID)) {
      return { problem: "Unbekannter Client." };
    }
    if (!redirectUris.has(redirectUri)) {
      return { problem: "Die redirect_uri ist nicht erlaubt." };
    }
    if (single(params, "response_type") !== "code") {
      return { problem: "Nur response_type=code ist erlaubt." };
    }
    if (
      single(params, "code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      return { problem: "PKCE mit S256 ist Pflicht." };
    }
    if (single(params, "resource") !== resource) {
      return {
        problem: "Der resource-Parameter passt nicht zu diesem Server.",
      };
    }
    if (state === "" || state.length > 512) {
      return { problem: "Der state-Parameter fehlt oder ist zu lang." };
    }
    return { request: { redirectUri, challenge, state } };
  }

  async function formOf(
    request: Request,
  ): Promise<URLSearchParams | undefined> {
    const type = request.headers.get("content-type") ?? "";
    if (!type.startsWith("application/x-www-form-urlencoded")) return;
    const text = await readText(request, maxFormBytes);
    return text === undefined ? undefined : new URLSearchParams(text);
  }

  function consentPage(request: AuthRequest) {
    const csrf = randomBytes(32).toString("base64url");
    const hidden = Object.entries({
      client_id: config.OAUTH_CLIENT_ID,
      redirect_uri: request.redirectUri,
      response_type: "code",
      code_challenge: request.challenge,
      code_challenge_method: "S256",
      state: request.state,
      resource,
      csrf,
    })
      .map(
        ([name, value]) =>
          `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`,
      )
      .join("");
    const response = page(
      "Zugriff freigeben",
      `<h1>Zugriff freigeben?</h1>
<p><strong>${request.redirectUri === config.OAUTH_CHATGPT_REDIRECT_URI ? "ChatGPT" : claudeRedirectUris.includes(request.redirectUri) ? "Claude" : config.OAUTH_ENABLE_GROK_REDIRECTS && grokRedirectUris.includes(request.redirectUri) ? "Grok Bot / Cursor" : "Weiterer MCP-Client"}</strong> möchte auf deine ChurchTools-Daten zugreifen.</p>
<p>Rückkehr nach: <code>${escapeHtml(request.redirectUri)}</code></p>
<form method="post" action="/authorize">${hidden}<button type="submit">Weiter mit GitHub</button></form>
<p>Nicht du? Schließe diese Seite.</p>`,
    );
    response.headers.append("set-cookie", cookie("__Host-csrf", csrf, 600));
    return response;
  }

  async function authorize(request: Request): Promise<Response> {
    const post = request.method === "POST";
    const params = post
      ? await formOf(request)
      : new URL(request.url).searchParams;
    if (!params) return page("Fehler", "<p>Ungültige Anfrage.</p>", 400);
    const checked = checkRequest(params);
    if ("problem" in checked) {
      return page("Fehler", `<p>${escapeHtml(checked.problem)}</p>`, 400);
    }
    if (!post) return consentPage(checked.request);

    const csrf = single(params, "csrf") ?? "";
    const origin = request.headers.get("origin");
    if (
      csrf === "" ||
      !safeEqual(csrf, cookieOf(request, "__Host-csrf") ?? "") ||
      (origin !== null && origin !== issuer)
    ) {
      return page("Fehler", "<p>Ungültige Anfrage. Starte neu.</p>", 400);
    }
    const now = Date.now();
    for (const [key, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(key);
    }
    if (pending.size >= maxPending) {
      return page("Fehler", "<p>Zu viele offene Anmeldungen.</p>", 429);
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    pending.set(state, {
      request: checked.request,
      verifier,
      expiresAt: now + consentSeconds * 1000,
    });
    const url = new URL("https://github.com/login/oauth/authorize");
    url.search = new URLSearchParams({
      client_id: config.GITHUB_CLIENT_ID,
      redirect_uri: githubRedirect,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      allow_signup: "false",
    }).toString();
    const response = reply(null, 303, { location: url.href });
    response.headers.append("set-cookie", cookie("__Host-txn", state, 600));
    response.headers.append("set-cookie", cookie("__Host-csrf", "", 0));
    return response;
  }

  /** The numeric id of the GitHub account behind `code`; the GitHub token lives only in this call. */
  async function githubId(code: string, verifier: string): Promise<number> {
    const call = (url: string, init: RequestInit) =>
      fetch(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    const tokenResponse = await call(
      "https://github.com/login/oauth/access_token",
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "user-agent": "churchtools-mcp",
        },
        body: JSON.stringify({
          client_id: config.GITHUB_CLIENT_ID,
          client_secret: config.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: githubRedirect,
          code_verifier: verifier,
        }),
      },
    );
    const { access_token } = githubToken.parse(await tokenResponse.json());
    const userResponse = await call("https://api.github.com/user", {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${access_token}`,
        "user-agent": "churchtools-mcp",
      },
    });
    return githubUser.parse(await userResponse.json()).id;
  }

  async function githubCallback(request: Request): Promise<Response> {
    const params = new URL(request.url).searchParams;
    const state = single(params, "state") ?? "";
    const entry = pending.get(state);
    pending.delete(state);
    const cleared = cookie("__Host-txn", "", 0);
    const fail = (message: string, status = 400) => {
      const response = page("Fehler", `<p>${escapeHtml(message)}</p>`, status);
      response.headers.append("set-cookie", cleared);
      return response;
    };
    if (
      !entry ||
      entry.expiresAt <= Date.now() ||
      !safeEqual(state, cookieOf(request, "__Host-txn") ?? "")
    ) {
      return fail("Die Anmeldung ist abgelaufen oder ungültig. Starte neu.");
    }
    const code = single(params, "code") ?? "";
    if (code === "" || code.length > 512) {
      return fail("Die GitHub-Anmeldung wurde abgebrochen.");
    }
    let id: number;
    try {
      id = await githubId(code, entry.verifier);
    } catch {
      audit({ event: "login_failed" });
      return fail("Die GitHub-Anmeldung ist fehlgeschlagen.", 502);
    }
    if (!config.ALLOWED_GITHUB_IDS.has(String(id))) {
      audit({ event: "login_denied", github_id: id });
      return fail("Dieser GitHub-Account ist nicht freigeschaltet.", 403);
    }
    audit({ event: "login_ok", github_id: id });
    const target = new URL(entry.request.redirectUri);
    target.searchParams.set(
      "code",
      issue(String(id), "code", codeSeconds, {
        redirect_uri: entry.request.redirectUri,
        code_challenge: entry.request.challenge,
      }),
    );
    target.searchParams.set("state", entry.request.state);
    const response = reply(null, 302, { location: target.href });
    response.headers.append("set-cookie", cleared);
    return response;
  }

  /** Client authentication by secret, in the body or as HTTP Basic. */
  function clientAuthenticated(request: Request, form: URLSearchParams) {
    let id = single(form, "client_id");
    let secret = single(form, "client_secret");
    const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (basic) {
      const decoded = Buffer.from(basic, "base64").toString();
      const split = decoded.indexOf(":");
      try {
        id = decodeURIComponent(decoded.slice(0, split));
        secret = decodeURIComponent(decoded.slice(split + 1));
      } catch {
        return false;
      }
    }
    // Both comparisons always run, so a wrong id costs the same as a wrong secret.
    const idOk = safeEqual(id ?? "", config.OAUTH_CLIENT_ID);
    const secretOk = safeEqual(secret ?? "", config.OAUTH_CLIENT_SECRET);
    return idOk && secretOk;
  }

  async function token(request: Request): Promise<Response> {
    const form = await formOf(request);
    if (!form) return oauthError("invalid_request", "Expected a form body");
    if (!clientAuthenticated(request, form)) {
      return oauthError("invalid_client", "Client authentication failed", 401);
    }
    const requested = single(form, "resource");
    if (requested !== undefined && requested !== resource) {
      return oauthError("invalid_target", "Unknown resource");
    }
    const grant = single(form, "grant_type");
    if (grant === "authorization_code") {
      const claims = claimsOf(single(form, "code") ?? "", "code");
      const verifier = single(form, "code_verifier") ?? "";
      if (!claims || !spend(claims)) {
        return oauthError("invalid_grant", "The code is invalid or used");
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        return oauthError("invalid_request", "code_verifier is malformed");
      }
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      if (
        single(form, "redirect_uri") !== claims.redirect_uri ||
        typeof claims.code_challenge !== "string" ||
        !safeEqual(challenge, claims.code_challenge)
      ) {
        return oauthError("invalid_grant", "redirect_uri or verifier differ");
      }
      return tokens(String(claims.sub));
    }
    if (grant === "refresh_token") {
      const claims = claimsOf(single(form, "refresh_token") ?? "", "refresh");
      if (!claims || !spend(claims)) {
        return oauthError("invalid_grant", "The refresh token is invalid");
      }
      return tokens(String(claims.sub));
    }
    return oauthError("unsupported_grant_type", "Unsupported grant_type");
  }

  const metadata = {
    protectedResource: {
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
    },
    authorizationServer: {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: [
        "client_secret_post",
        "client_secret_basic",
      ],
    },
  };

  return {
    /** The OAuth routes; `undefined` for any other path. */
    async handle(request: Request): Promise<Response | undefined> {
      const { pathname } = new URL(request.url);
      const method = request.method;
      const only = (...methods: string[]) =>
        methods.includes(method)
          ? undefined
          : reply(null, 405, { allow: methods.join(", ") });
      switch (pathname) {
        case "/.well-known/oauth-protected-resource":
        case "/.well-known/oauth-protected-resource/mcp":
          return only("GET") ?? json(metadata.protectedResource);
        case "/.well-known/oauth-authorization-server":
          return only("GET") ?? json(metadata.authorizationServer);
        case "/authorize":
          return only("GET", "POST") ?? authorize(request);
        case "/oauth/github/callback":
          return only("GET") ?? githubCallback(request);
        case "/token":
          return only("POST") ?? token(request);
      }
    },

    /** The GitHub id behind a valid access token; `undefined` for anything else. */
    verifyAccess(bearer: string): string | undefined {
      const sub = claimsOf(bearer, "access")?.sub;
      return typeof sub === "string" ? sub : undefined;
    },
  };
}
