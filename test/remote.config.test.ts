import { expect, test } from "vitest";
import { readConfig } from "../src/config.js";
import { readRemoteConfig } from "../src/remote/config.js";
import { remoteEnv } from "./remote-fixture.js";

function errorOf(env: NodeJS.ProcessEnv): string {
  const result = readRemoteConfig(env);
  if (result.ok) throw new Error("expected readRemoteConfig to fail");
  return result.error;
}

test("a complete environment yields the settings with safe defaults", () => {
  const result = readRemoteConfig(remoteEnv);

  expect(result.ok && result.config).toMatchObject({
    PUBLIC_URL: "https://mcp.example.org",
    TOKEN_EPOCH: "1",
    CT_READONLY: true,
    CT_REMOTE_GENERIC_API: false,
    OAUTH_ENABLE_GROK_REDIRECTS: false,
    PORT: 8080,
  });
  expect(result.ok && [...result.config.ALLOWED_GITHUB_IDS]).toEqual(["1001"]);
});

test.each(["true", "false"])("Grok callback opt-in accepts %s", (value) => {
  const result = readRemoteConfig({
    ...remoteEnv,
    OAUTH_ENABLE_GROK_REDIRECTS: value,
  });
  expect(result.ok && result.config.OAUTH_ENABLE_GROK_REDIRECTS).toBe(
    value === "true",
  );
});

test("a list of ids is split and trimmed", () => {
  const result = readRemoteConfig({
    ...remoteEnv,
    ALLOWED_GITHUB_IDS: " 1001, 42 ",
  });

  expect(result.ok && [...result.config.ALLOWED_GITHUB_IDS]).toEqual([
    "1001",
    "42",
  ]);
});

test.each([
  ["PUBLIC_URL", undefined],
  ["PUBLIC_URL", "http://mcp.example.org"],
  ["PUBLIC_URL", "https://mcp.example.org/path"],
  ["PUBLIC_URL", "https://user:pw@mcp.example.org"],
  ["OAUTH_CLIENT_ID", ""],
  ["OAUTH_CHATGPT_REDIRECT_URI", ""],
  ["OAUTH_CHATGPT_REDIRECT_URI", "http://chatgpt.com/connector/oauth/expected"],
  [
    "OAUTH_CHATGPT_REDIRECT_URI",
    "https://chatgpt.com.example/connector/oauth/expected",
  ],
  ["OAUTH_CHATGPT_REDIRECT_URI", "https://chatgpt.com/connector/oauth/*"],
  [
    "OAUTH_CHATGPT_REDIRECT_URI",
    "https://chatgpt.com/connector/oauth/expected?x=1",
  ],
  [
    "OAUTH_CHATGPT_REDIRECT_URI",
    "https://chatgpt.com/connector/oauth/expected\n",
  ],
  ["OAUTH_CLIENT_SECRET", "short"],
  ["GITHUB_CLIENT_ID", undefined],
  ["GITHUB_CLIENT_SECRET", " "],
  ["ALLOWED_GITHUB_IDS", ""],
  ["ALLOWED_GITHUB_IDS", "octocat"],
  ["ALLOWED_GITHUB_IDS", "1001,,2"],
  ["JWT_SECRET", "x".repeat(31)],
  ["JWT_SECRET", undefined],
  ["TOKEN_EPOCH", "abc"],
  ["CT_READONLY", "yes"],
  ["OAUTH_ENABLE_GROK_REDIRECTS", "yes"],
  ["OAUTH_ENABLE_GROK_REDIRECTS", "1"],
  ["OAUTH_ENABLE_GROK_REDIRECTS", ""],
  ["CT_REMOTE_GENERIC_API", "1"],
  ["PORT", "0"],
  ["PORT", "http"],
])("%s = %j is refused and named", (name, value) => {
  expect(errorOf({ ...remoteEnv, [name]: value })).toContain(name);
});

test.each([
  "https://www.cursor.com/bot/mcp/oauth/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "https://grok.com/connectors-oauth-exchange-code/",
])("accepts one exact extra HTTPS callback: %s", (uri) => {
  const result = readRemoteConfig({
    ...remoteEnv,
    OAUTH_EXTRA_REDIRECT_URI: uri,
  });
  expect(result.ok && result.config.OAUTH_EXTRA_REDIRECT_URI).toBe(uri);
});

test.each([
  "",
  "http://www.cursor.com/bot/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "https://www.cursor.com/bot/mcp/oauth/*",
  "https://www.cursor.com/bot/mcp/oauth/callback?x=1",
  "https://www.cursor.com/bot/mcp/oauth/callback#fragment",
  "https://user:pw@www.cursor.com/callback",
  "https://www.cursor.com/callback\n",
  "https://www.cursor.com/callback ",
  "https://www.cursor.com/a/../callback",
  "https://WWW.cursor.com/callback",
])("refuses an unsafe or noncanonical extra callback: %j", (uri) => {
  expect(errorOf({ ...remoteEnv, OAUTH_EXTRA_REDIRECT_URI: uri })).toContain(
    "OAUTH_EXTRA_REDIRECT_URI",
  );
});

test("no error text echoes a secret", () => {
  const text = errorOf({
    ...remoteEnv,
    JWT_SECRET: "tooShort-S3cret",
    OAUTH_CLIENT_SECRET: "alsoShort-S3cret",
  });

  expect(text).not.toContain("S3cret");
});

test("CT_LOGIN_TOKEN replaces username and password", () => {
  const result = readConfig({
    CT_URL: "https://example.church.tools",
    CT_LOGIN_TOKEN: " abc123 ",
  });

  expect(result).toEqual({
    ok: true,
    config: { url: "https://example.church.tools", loginToken: "abc123" },
  });
});

test("with a token, an empty username and password do not matter", () => {
  const result = readConfig({
    CT_URL: "https://example.church.tools",
    CT_LOGIN_TOKEN: "abc123",
    CT_USERNAME: "",
    CT_PASSWORD: "",
  });

  expect(result.ok && result.config.loginToken).toBe("abc123");
});

test.each(["abc 123", "abc\n123", "abc\r\nX-Evil: 1", "tokän", "a,b"])(
  "a login token like %j is refused without echoing it",
  (token) => {
    const result = readConfig({
      CT_URL: "https://example.church.tools",
      CT_LOGIN_TOKEN: token,
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("CT_LOGIN_TOKEN");
    expect(!result.ok && result.error).not.toContain(token);
  },
);

test("a blank token falls back to username and password", () => {
  const result = readConfig({
    CT_URL: "https://example.church.tools",
    CT_LOGIN_TOKEN: "  ",
  });

  expect(!result.ok && result.error).toContain("CT_USERNAME");
});
