import { createHmac } from "node:crypto";
import { expect, test } from "vitest";
import { json } from "./fake-fetch.js";
import {
  accessToken,
  authorizeParams,
  callback,
  claims,
  clientSecret,
  codeOf,
  cookieOf,
  exchange,
  form,
  githubToken,
  jsonOf,
  jwtSecret,
  loginAs,
  makeApp,
  publicUrl,
  rpc,
  secrets,
  verifier,
} from "./remote-fixture.js";

const githubAnswers = (id = 1001) => [
  json({ access_token: githubToken }),
  json({ id, login: "someone" }),
];

function expectNoSecrets(text: string): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

async function tokensOf(app: ReturnType<typeof makeApp>) {
  const code = codeOf(await loginAs(app));
  const response = await exchange(app, {
    grant_type: "authorization_code",
    code,
    redirect_uri: callback,
    code_verifier: verifier,
  });
  return jsonOf(response) as Promise<{
    access_token: string;
    refresh_token: string;
    expires_in: number;
  }>;
}

const refresh = (app: ReturnType<typeof makeApp>, token: string) =>
  exchange(app, { grant_type: "refresh_token", refresh_token: token });

test("a full login yields tokens that open /mcp", async () => {
  const app = makeApp({}, ...githubAnswers());

  const tokens = await tokensOf(app);
  const ok = await rpc(app, tokens.access_token, { method: "tools/list" });

  expect(tokens.expires_in).toBe(600);
  expect(ok.status).toBe(200);
});

test("the GitHub exchange uses PKCE, asks for no scope and the token never leaves", async () => {
  const app = makeApp({}, ...githubAnswers());

  const response = await loginAs(app);
  const [exchangeCall, userCall] = app.calls;

  expect(exchangeCall?.path).toBe("/login/oauth/access_token");
  expect(exchangeCall?.body).toMatchObject({
    code: "gh-code",
    code_verifier: expect.stringMatching(/^[\w-]{43}$/) as unknown,
  });
  expect(userCall?.path).toBe("/user");
  expect(userCall?.headers.get("authorization")).toBe(`Bearer ${githubToken}`);
  expectNoSecrets([response.headers.get("location"), ...app.lines].join("\n"));
});

test("the consent page sends the visitor to GitHub with state and PKCE, bound to cookies", async () => {
  const app = makeApp();

  const consent = await app.send(
    `/authorize?${new URLSearchParams(authorizeParams())}`,
  );

  expect(consent.status).toBe(200);
  expect(consent.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  );
  // With no-referrer the browser posts the form with `Origin: null`, which the CSRF check refuses.
  expect(consent.headers.get("referrer-policy")).toBe("same-origin");
  const cookie = consent.headers.getSetCookie()[0] ?? "";
  expect(cookie).toMatch(
    /^__Host-csrf=.+; Path=\/; Secure; HttpOnly; SameSite=Lax/,
  );
  expect(cookie).not.toMatch(/Domain/i);
  expect(await consent.text()).toContain('method="post"');
});

test("an allowed GitHub account is logged with its id", async () => {
  const app = makeApp({}, ...githubAnswers());

  await loginAs(app);

  const line = JSON.parse(app.lines.at(-1) ?? "{}") as Record<string, unknown>;
  expect(line).toMatchObject({ event: "login_ok", github_id: 1001 });
  expectNoSecrets(app.lines.join("\n"));
});

test("a foreign GitHub account gets no code and is logged by id only", async () => {
  const app = makeApp({}, ...githubAnswers(2002));

  const response = await loginAs(app);

  expect(response.status).toBe(403);
  expect(response.headers.get("location")).toBeNull();
  const line = JSON.parse(app.lines.at(-1) ?? "{}") as Record<string, unknown>;
  expect(line).toMatchObject({ event: "login_denied", github_id: 2002 });
  expectNoSecrets(app.lines.join("\n"));
});

test.each([
  "https://evil.example/api/mcp/auth_callback",
  `${callback}/`,
  `${callback}?x=1`,
  "https://claude.ai.evil.example/api/mcp/auth_callback",
  "http://claude.ai/api/mcp/auth_callback",
  "",
])("authorize refuses the redirect_uri %j and sets no cookie", async (uri) => {
  const app = makeApp();

  const response = await app.send(
    `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
  );

  expect(response.status).toBe(400);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.getSetCookie()).toEqual([]);
});

const chatgptCallback = "https://chatgpt.com/connector/oauth/expected-client_1";
const chatgptStableCallback =
  "https://chatgpt.com/connector_platform_oauth_redirect";

test.each([chatgptCallback, chatgptStableCallback])(
  "accepts the exact ChatGPT callback only after opt-in: %s",
  async (uri) => {
    const params = authorizeParams({ redirect_uri: uri });
    const path = `/authorize?${new URLSearchParams(params)}`;
    const defaultResponse = await makeApp().send(path);
    expect(defaultResponse.status).toBe(400);
    expect(defaultResponse.headers.has("location")).toBe(false);

    const app = makeApp(
      { OAUTH_CHATGPT_REDIRECT_URI: uri },
      ...githubAnswers(),
    );
    const consent = await app.send(path);
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("<strong>ChatGPT</strong>");
    const returned = await loginAs(app, params);
    const redirect = new URL(returned.headers.get("location") ?? "");
    expect(`${redirect.origin}${redirect.pathname}`).toBe(uri);
    expect(redirect.searchParams.get("state")).toBe("client-state");

    const token = await exchange(app, {
      grant_type: "authorization_code",
      code: codeOf(returned),
      redirect_uri: uri,
      code_verifier: verifier,
      resource: `${publicUrl}/mcp`,
    });
    expect(token.status).toBe(200);
    expect((await jsonOf(token)).token_type).toBe("Bearer");
  },
);

test("ChatGPT opt-in keeps Claude and does not allow other callbacks", async () => {
  const app = makeApp({ OAUTH_CHATGPT_REDIRECT_URI: chatgptCallback });

  for (const uri of [callback, "https://claude.com/api/mcp/auth_callback"]) {
    const consent = await app.send(
      `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
    );
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain("<strong>Claude</strong>");
  }

  for (const uri of [chatgptStableCallback, `${chatgptCallback}-different`]) {
    const denied = await app.send(
      `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
    );
    expect(denied.status).toBe(400);
    expect(denied.headers.has("location")).toBe(false);
  }
});

const extraCallback = "https://www.cursor.com/bot/mcp/oauth/callback";

test("extra HTTPS callback is opt-in and still requires GitHub, PKCE and static client authentication", async () => {
  const params = authorizeParams({ redirect_uri: extraCallback });
  const path = `/authorize?${new URLSearchParams(params)}`;
  expect((await makeApp().send(path)).status).toBe(400);
  const app = makeApp(
    {
      OAUTH_EXTRA_REDIRECT_URI: extraCallback,
      OAUTH_CHATGPT_REDIRECT_URI: chatgptCallback,
    },
    ...githubAnswers(),
  );
  const consent = await app.send(path);
  expect(consent.status).toBe(200);
  expect(await consent.text()).toContain(
    "<strong>Weiterer MCP-Client</strong>",
  );
  const returned = await loginAs(app, params);
  const redirect = new URL(returned.headers.get("location") ?? "");
  expect(redirect.origin + redirect.pathname).toBe(extraCallback);
  expect(redirect.searchParams.get("state")).toBe("client-state");
  const tokenParams = {
    grant_type: "authorization_code",
    code: codeOf(returned),
    redirect_uri: extraCallback,
    code_verifier: verifier,
    resource: `${publicUrl}/mcp`,
  };
  expect(
    (await exchange(app, { ...tokenParams, client_secret: "wrong" })).status,
  ).toBe(401);
  const result = await exchange(app, tokenParams);
  expect(result.status).toBe(200);
  const token = (await jsonOf(result)).access_token as string;
  expect((await rpc(app, token, { method: "tools/list" })).status).toBe(200);
  for (const uri of [
    callback,
    "https://claude.com/api/mcp/auth_callback",
    chatgptCallback,
  ]) {
    expect(
      (
        await app.send(
          `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
        )
      ).status,
    ).toBe(200);
  }
  for (const uri of [
    `${extraCallback}/`,
    `${extraCallback}?x=1`,
    "https://www.cursor.com.evil.example/bot/mcp/oauth/callback",
    "https://www.cursor.com/agents/mcp/oauth/callback",
  ]) {
    expect(
      (
        await app.send(
          `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
        )
      ).status,
    ).toBe(400);
  }
});

const grokCallbacks = [
  "https://www.cursor.com/bot/mcp/oauth/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://grok.com/connectors-oauth-exchange-code/",
];

test.each(grokCallbacks)(
  "Grok opt-in enables the exact callback with a complete mocked login: %s",
  async (uri) => {
    const params = authorizeParams({ redirect_uri: uri });
    const path = `/authorize?${new URLSearchParams(params)}`;
    for (const app of [
      makeApp(),
      makeApp({ OAUTH_ENABLE_GROK_REDIRECTS: "false" }),
    ]) {
      const denied = await app.send(path);
      expect(denied.status).toBe(400);
      expect(denied.headers.has("location")).toBe(false);
    }
    const app = makeApp(
      { OAUTH_ENABLE_GROK_REDIRECTS: "true" },
      ...githubAnswers(),
    );
    const consent = await app.send(path);
    expect(consent.status).toBe(200);
    expect(await consent.text()).toContain(
      "<strong>Grok Bot / Cursor</strong>",
    );
    const returned = await loginAs(app, params);
    const redirect = new URL(returned.headers.get("location") ?? "");
    expect(redirect.origin + redirect.pathname).toBe(uri);
    expect(redirect.searchParams.get("state")).toBe("client-state");
    const result = await exchange(app, {
      grant_type: "authorization_code",
      code: codeOf(returned),
      redirect_uri: uri,
      code_verifier: verifier,
      resource: `${publicUrl}/mcp`,
    });
    expect(result.status).toBe(200);
    expect(
      (
        await rpc(app, (await jsonOf(result)).access_token as string, {
          method: "tools/list",
        })
      ).status,
    ).toBe(200);
  },
);

test("Grok opt-in preserves explicit legacy callbacks and only enables the three exact vendor URLs", async () => {
  const custom = "https://trusted.example/oauth/callback";
  const app = makeApp({
    OAUTH_ENABLE_GROK_REDIRECTS: "true",
    OAUTH_EXTRA_REDIRECT_URI: custom,
    OAUTH_CHATGPT_REDIRECT_URI: chatgptCallback,
  });
  for (const uri of [
    ...grokCallbacks,
    callback,
    "https://claude.com/api/mcp/auth_callback",
    chatgptCallback,
    custom,
  ]) {
    const response = await app.send(
      `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
    );
    expect(response.status).toBe(200);
  }
  for (const uri of [
    "http://localhost:8787/callback",
    "http://127.0.0.1:8787/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    `${grokCallbacks[0]}/`,
    `${grokCallbacks[1]}?x=1`,
    "https://grok.com/connectors-oauth-exchange-code",
    "https://www.cursor.com/other",
    "https://grok.com.evil.example/connectors-oauth-exchange-code/",
  ]) {
    const response = await app.send(
      `/authorize?${new URLSearchParams(authorizeParams({ redirect_uri: uri }))}`,
    );
    expect(response.status).toBe(400);
    expect(response.headers.has("location")).toBe(false);
  }
});

test("claude.com is an allowed callback as well", async () => {
  const uri = "https://claude.com/api/mcp/auth_callback";
  const app = makeApp({}, ...githubAnswers());

  const response = await loginAs(app, authorizeParams({ redirect_uri: uri }));

  const location = new URL(response.headers.get("location") ?? "");
  expect(location.origin + location.pathname).toBe(uri);
  expect(location.searchParams.get("code")).toBeTruthy();
  expect(location.searchParams.get("state")).toBe("client-state");
});

test.each([
  ["a missing challenge", { code_challenge: "" }],
  ["the plain method", { code_challenge_method: "plain" }],
  ["a short challenge", { code_challenge: "abc" }],
  ["a wrong client id", { client_id: "someone-else" }],
  ["a wrong resource", { resource: `${publicUrl}/other` }],
  ["a foreign resource", { resource: "https://evil.example/mcp" }],
  ["a missing resource", { resource: "" }],
  ["a missing state", { state: "" }],
  ["the token response type", { response_type: "token" }],
])("authorize refuses %s", async (_, over) => {
  const app = makeApp();

  const response = await app.send(
    `/authorize?${new URLSearchParams(authorizeParams(over))}`,
  );

  expect(response.status).toBe(400);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("a repeated parameter is refused", async () => {
  const app = makeApp();
  const query = `${new URLSearchParams(authorizeParams())}&redirect_uri=https://evil.example`;

  const response = await app.send(`/authorize?${query}`);

  expect(response.status).toBe(400);
});

test("the consent form needs the cookie that matches its CSRF value", async () => {
  const app = makeApp();
  const params = authorizeParams();
  const post = (cookie: string, csrf: string) =>
    app.send("/authorize", {
      ...form({ ...params, csrf }),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie && { cookie }),
      },
    });

  const none = await post("", "abc");
  const wrong = await post("__Host-csrf=other", "abc");
  const empty = await post("__Host-csrf=", "");

  for (const response of [none, wrong, empty]) {
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  }
});

test("the callback needs the cookie of the same login and spends the state", async () => {
  const app = makeApp({}, ...githubAnswers());
  const params = authorizeParams();
  const consent = await app.send(`/authorize?${new URLSearchParams(params)}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await consent.text())?.[1];
  const toGithub = await app.send("/authorize", {
    ...form({ ...params, csrf: csrf ?? "" }),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: `__Host-csrf=${cookieOf(consent, "__Host-csrf")}`,
    },
  });
  const state = new URL(
    toGithub.headers.get("location") ?? "",
  ).searchParams.get("state");
  const url = `/oauth/github/callback?code=gh-code&state=${state}`;

  const otherBrowser = await app.send(url);
  const wrongCookie = await app.send(url, {
    headers: { cookie: "__Host-txn=other" },
  });

  expect(toGithub.status).toBe(303);
  expect(new URL(toGithub.headers.get("location") ?? "").host).toBe(
    "github.com",
  );
  expect(otherBrowser.status).toBe(400);
  expect(wrongCookie.status).toBe(400);
  expect(app.calls).toHaveLength(0);
});

test("an authorization code works once", async () => {
  const app = makeApp({}, ...githubAnswers());
  const code = codeOf(await loginAs(app));
  const params = {
    grant_type: "authorization_code",
    code,
    redirect_uri: callback,
    code_verifier: verifier,
  };

  const first = await exchange(app, params);
  const second = await exchange(app, params);

  expect(first.status).toBe(200);
  expect(second.status).toBe(400);
  expect(await jsonOf(second)).toMatchObject({ error: "invalid_grant" });
});

test.each([
  ["a wrong verifier", { code_verifier: `${verifier}x` }],
  ["a missing verifier", { code_verifier: "" }],
  ["a short verifier", { code_verifier: "short" }],
  [
    "another redirect_uri",
    { redirect_uri: "https://claude.com/api/mcp/auth_callback" },
  ],
  ["a foreign resource", { resource: "https://evil.example/mcp" }],
])("the token endpoint refuses %s", async (_, over) => {
  const app = makeApp({}, ...githubAnswers());
  const code = codeOf(await loginAs(app));

  const response = await exchange(app, {
    grant_type: "authorization_code",
    code,
    redirect_uri: callback,
    code_verifier: verifier,
    ...over,
  });

  expect(response.status).toBe(400);
  expect(await jsonOf(response)).not.toHaveProperty("access_token");
});

test("a wrong client secret is invalid_client, and Basic authentication works", async () => {
  const app = makeApp({}, ...githubAnswers());
  const code = codeOf(await loginAs(app));
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: callback,
    code_verifier: verifier,
  });
  const post = (secret: string) =>
    app.send("/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`claude-client:${secret}`).toString("base64")}`,
      },
      body: params.toString(),
    });

  const wrong = await post("wrong");
  const right = await post(clientSecret);

  expect(wrong.status).toBe(401);
  expect(right.status).toBe(200);
});

test("a code is no access token and an access token is no refresh token", async () => {
  const app = makeApp({}, ...githubAnswers());
  const code = codeOf(await loginAs(app));

  const asAccess = await rpc(app, code, { method: "tools/list" });
  const asRefresh = await refresh(app, accessToken());

  expect(asAccess.status).toBe(401);
  expect(asRefresh.status).toBe(400);
});

const hs512 = (payload: object) => {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${part({ alg: "HS512", typ: "JWT" })}.${part(payload)}`;
  return `${body}.${createHmac("sha512", jwtSecret).update(body).digest("base64url")}`;
};
const unsigned = (payload: object) => {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(payload)}.`;
};

test.each([
  ["a wrong audience", () => accessToken({ aud: "https://evil.example/mcp" })],
  ["a wrong issuer", () => accessToken({ iss: "https://evil.example" })],
  ["a refresh token", () => accessToken({ typ: "refresh" })],
  ["a code", () => accessToken({ typ: "code" })],
  [
    "an expired token",
    () => accessToken({ exp: Math.floor(Date.now() / 1000) - 1 }),
  ],
  ["a token without expiry", () => accessToken({ exp: undefined })],
  ["another epoch", () => accessToken({ epoch: "0" })],
  ["a user off the allowlist", () => accessToken({ sub: "2002" })],
  ["a token without jti", () => accessToken({ jti: undefined })],
  ["the algorithm none", () => unsigned(claims())],
  ["another algorithm", () => hs512(claims())],
  ["a tampered signature", () => `${accessToken().slice(0, -4)}AAAA`],
  ["garbage", () => "not.a.jwt"],
])("/mcp refuses %s", async (_, token) => {
  const app = makeApp();

  const response = await rpc(app, token(), { method: "tools/list" });

  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toContain(
    'error="invalid_token"',
  );
});

test("a refresh token stops working after its owner leaves the allowlist", async () => {
  const issuing = makeApp({}, ...githubAnswers());
  const tokens = await tokensOf(issuing);
  const later = makeApp({ ALLOWED_GITHUB_IDS: "2002" });

  const refreshed = await refresh(later, tokens.refresh_token);
  const used = await rpc(later, tokens.access_token, { method: "tools/list" });

  expect(refreshed.status).toBe(400);
  expect(await jsonOf(refreshed)).toMatchObject({ error: "invalid_grant" });
  expect(used.status).toBe(401);
});

test("raising TOKEN_EPOCH ends every token", async () => {
  const tokens = await tokensOf(makeApp({}, ...githubAnswers()));
  const later = makeApp({ TOKEN_EPOCH: "2" });

  const refreshed = await refresh(later, tokens.refresh_token);
  const used = await rpc(later, tokens.access_token, { method: "tools/list" });

  expect(refreshed.status).toBe(400);
  expect(used.status).toBe(401);
});

test("a refresh token works once and brings a new pair", async () => {
  const app = makeApp({}, ...githubAnswers());
  const tokens = await tokensOf(app);

  const first = await refresh(app, tokens.refresh_token);
  const replay = await refresh(app, tokens.refresh_token);
  const next = (await jsonOf(first)) as {
    access_token: string;
    refresh_token: string;
  };

  expect(first.status).toBe(200);
  expect(next.refresh_token).not.toBe(tokens.refresh_token);
  expect(replay.status).toBe(400);
  expect(
    (await rpc(app, next.access_token, { method: "tools/list" })).status,
  ).toBe(200);
});

test("/mcp without a token is 401 and points to the metadata", async () => {
  const app = makeApp();

  const response = await rpc(app, undefined, { method: "tools/list" });
  const get = await app.send("/mcp");

  expect(response.status).toBe(401);
  expect(response.headers.get("www-authenticate")).toBe(
    `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"`,
  );
  expect(get.status).toBe(401);
});

test("/mcp answers only POST, even with a valid token", async () => {
  const app = makeApp();

  const response = await app.send("/mcp", {
    headers: { authorization: `Bearer ${accessToken()}` },
  });

  expect(response.status).toBe(405);
});

test("the metadata names this server, S256 only and no registration", async () => {
  const app = makeApp();

  const resource = await jsonOf(
    await app.send("/.well-known/oauth-protected-resource"),
  );
  const server = await jsonOf(
    await app.send("/.well-known/oauth-authorization-server"),
  );

  expect(resource).toMatchObject({
    resource: `${publicUrl}/mcp`,
    authorization_servers: [publicUrl],
  });
  expect(server).toMatchObject({
    issuer: publicUrl,
    token_endpoint: `${publicUrl}/token`,
    code_challenge_methods_supported: ["S256"],
  });
  expect(server).not.toHaveProperty("registration_endpoint");
  expect((await app.send("/register", { method: "POST" })).status).toBe(404);
});

test("/healthz answers without a login and without data", async () => {
  const app = makeApp();

  const response = await app.send("/healthz");

  expect(response.status).toBe(200);
  expect(await response.text()).toBe("ok");
});

test("an address that asks too often is limited, more strictly on the login routes", async () => {
  const app = makeApp();
  const statuses: number[] = [];
  for (let i = 0; i < 21; i++) {
    statuses.push((await app.send("/token", form({}))).status);
  }

  const other = await app.send("/token", form({}), "10.9.9.9");
  const general = await app.send("/nothing");

  expect(statuses.slice(0, 20)).not.toContain(429);
  expect(statuses[20]).toBe(429);
  expect(other.status).not.toBe(429);
  expect(general.status).toBe(404);
});

test("the Fly client address, not the socket, decides the limit", async () => {
  const app = makeApp();
  for (let i = 0; i < 20; i++) {
    await app.send("/token", {
      ...form({}),
      headers: { "fly-client-ip": "1.2.3.4" },
    });
  }

  const limited = await app.send(
    "/token",
    {
      ...form({}),
      headers: { "fly-client-ip": "1.2.3.4" },
    },
    "10.0.0.99",
  );
  const other = await app.send("/token", form({}), "10.0.0.1");

  expect(limited.status).toBe(429);
  expect(other.status).not.toBe(429);
});
