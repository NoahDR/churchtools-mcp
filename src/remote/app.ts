import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { type Shared, createServer, createShared } from "../server.js";
import { auditToolCalls, createAudit } from "./audit.js";
import type { RemoteConfig } from "./config.js";
import { createOAuth } from "./oauth.js";
import { createRateLimit } from "./ratelimit.js";
import { json, readText, reply } from "./web.js";

const maxMcpBytes = 1024 * 1024;
const generalLimit = 120;
const strictLimit = 20;

export interface AppDependencies {
  env: NodeJS.ProcessEnv;
  config: RemoteConfig;
  fetch: typeof globalThis.fetch;
  cacheDir?: string;
  /** Where audit lines go; one JSON line per call. */
  write?: (line: string) => void;
}

/** The whole remote server as a function of a request and the address it came from. */
export function createApp({
  env,
  config,
  fetch,
  cacheDir,
  write = (line) => console.log(line),
}: AppDependencies) {
  const audit = createAudit(write);
  const oauth = createOAuth({ config, fetch, audit });
  const shared: Shared = createShared({ env, fetch, cacheDir });
  const allow = createRateLimit();
  const remote = {
    readonly: config.CT_READONLY,
    genericApi: config.CT_REMOTE_GENERIC_API,
  };
  const metadata = `${config.PUBLIC_URL}/.well-known/oauth-protected-resource`;

  function unauthorized(tokenGiven: boolean): Response {
    const error = tokenGiven ? ', error="invalid_token"' : "";
    return json({ error: "unauthorized" }, 401, {
      "www-authenticate": `Bearer resource_metadata="${metadata}"${error}`,
    });
  }

  async function mcp(request: Request): Promise<Response> {
    const bearer = /^Bearer (\S+)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!bearer || !oauth.verifyAccess(bearer)) {
      if (bearer) audit({ event: "mcp_unauthorized" });
      return unauthorized(bearer !== undefined);
    }
    // Stateless: no session ids, and a GET would open a stream nobody needs.
    if (request.method !== "POST") {
      return reply(null, 405, { allow: "POST" });
    }
    const text = await readText(request, maxMcpBytes);
    if (text === undefined) return json({ error: "too_large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const server = createServer({ env, fetch, cacheDir, shared, remote });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: maxMcpBytes,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, {
        parsedBody: body,
      });
      const answer = await response.text();
      auditToolCalls(audit, body, answer);
      return reply(
        answer || null,
        response.status,
        Object.fromEntries(response.headers),
      );
    } finally {
      await server.close();
    }
  }

  return async function handle(
    request: Request,
    socketIp: string,
  ): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") {
      return reply("ok", 200, { "content-type": "text/plain" });
    }
    const strict =
      pathname === "/authorize" ||
      pathname === "/token" ||
      pathname.startsWith("/oauth/");
    const ip = request.headers.get("fly-client-ip") ?? socketIp;
    if (!allow(`${strict}:${ip}`, strict ? strictLimit : generalLimit)) {
      audit({ event: "rate_limited" });
      return json({ error: "too_many_requests" }, 429, {
        "retry-after": "60",
      });
    }
    try {
      const answer = await oauth.handle(request);
      if (answer) return answer;
      if (pathname === "/mcp") return await mcp(request);
      return json({ error: "not_found" }, 404);
    } catch {
      // The reason may hold personal data: it is neither logged nor sent.
      audit({ event: "error" });
      return json({ error: "server_error" }, 500);
    }
  };
}
