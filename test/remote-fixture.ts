import { createHash } from "node:crypto";
import { createApp } from "../src/remote/app.js";
import { readRemoteConfig } from "../src/remote/config.js";
import { signJwt } from "../src/remote/jwt.js";
import { fakeFetch } from "./fake-fetch.js";

export const publicUrl = "https://mcp.example.org";
export const callback = "https://claude.ai/api/mcp/auth_callback";
export const loginToken = "ct-L0gin-T0ken-S3cret";
export const githubToken = "gho_G1tHub-S3cret";
export const clientSecret = "client-S3cret-0123456789-0123456789";
export const jwtSecret = "jwt-S3cret-0123456789-0123456789-abcdef";
export const verifier = "verifier-0123456789-0123456789-0123456789-abc";
export const challenge = createHash("sha256")
  .update(verifier)
  .digest("base64url");
export const secrets = [
  loginToken,
  githubToken,
  clientSecret,
  jwtSecret,
  "gh-S3cret",
];

export const remoteEnv = {
  PUBLIC_URL: publicUrl,
  OAUTH_CLIENT_ID: "claude-client",
  OAUTH_CLIENT_SECRET: clientSecret,
  GITHUB_CLIENT_ID: "gh-client",
  GITHUB_CLIENT_SECRET: "gh-S3cret",
  ALLOWED_GITHUB_IDS: "1001",
  JWT_SECRET: jwtSecret,
  CT_URL: "https://example.org/churchtools",
  CT_LOGIN_TOKEN: loginToken,
};

export function makeApp(
  overrides: Record<string, string> = {},
  ...responses: (Response | Error)[]
) {
  const config = readRemoteConfig({ ...remoteEnv, ...overrides });
  if (!config.ok) throw new Error(config.error);
  const { fetch, calls } = fakeFetch(...responses);
  const lines: string[] = [];
  const app = createApp({
    env: { ...remoteEnv, ...overrides },
    config: config.config,
    fetch,
    write: (line) => lines.push(line),
  });
  const send = (path: string, init?: RequestInit, ip = "10.0.0.1") =>
    app(new Request(`${publicUrl}${path}`, init), ip);
  return { send, calls, lines };
}

export type App = ReturnType<typeof makeApp>;

export function authorizeParams(over: Record<string, string> = {}) {
  return {
    response_type: "code",
    client_id: "claude-client",
    redirect_uri: callback,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "client-state",
    resource: `${publicUrl}/mcp`,
    ...over,
  };
}

export const form = (params: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});

export function cookieOf(response: Response, name: string): string {
  const header = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith(`${name}=`));
  return header?.split(";")[0]?.slice(name.length + 1) ?? "";
}

export async function jsonOf(
  response: Response,
): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

/** Consent, then GitHub: the response of the callback, which holds the code in its location. */
export async function loginAs(
  app: App,
  params: Record<string, string> = authorizeParams(),
): Promise<Response> {
  const consent = await app.send(`/authorize?${new URLSearchParams(params)}`);
  const html = await consent.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const toGithub = await app.send("/authorize", {
    ...form({ ...params, csrf }),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-csrf=${cookieOf(consent, "__Host-csrf")}`,
    },
  });
  const state = new URL(
    toGithub.headers.get("location") ?? "",
  ).searchParams.get("state");
  return app.send(`/oauth/github/callback?code=gh-code&state=${state}`, {
    headers: { cookie: `__Host-txn=${cookieOf(toGithub, "__Host-txn")}` },
  });
}

export function codeOf(callbackResponse: Response): string {
  const location = callbackResponse.headers.get("location") ?? "";
  return new URL(location).searchParams.get("code") ?? "";
}

export function exchange(app: App, params: Record<string, string>) {
  return app.send(
    "/token",
    form({
      client_id: "claude-client",
      client_secret: clientSecret,
      ...params,
    }),
  );
}

export function claims(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: publicUrl,
    aud: `${publicUrl}/mcp`,
    sub: "1001",
    typ: "access",
    iat: now,
    exp: now + 600,
    jti: crypto.randomUUID(),
    epoch: "1",
    ...over,
  };
}

export const accessToken = (over: Record<string, unknown> = {}) =>
  signJwt(claims(over), jwtSecret);

export function rpc(app: App, token: string | undefined, message: object) {
  return app.send("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
  });
}

export async function toolNames(app: App): Promise<string[]> {
  const response = await rpc(app, accessToken(), { method: "tools/list" });
  const { result } = (await response.json()) as {
    result: { tools: { name: string }[] };
  };
  return result.tools.map((tool) => tool.name).sort();
}
