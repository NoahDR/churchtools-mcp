import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "./config.js";
import { createApp } from "./remote/app.js";
import { readRemoteConfig } from "./remote/config.js";

const maxBodyBytes = 1024 * 1024;

const remote = readRemoteConfig(process.env);
const ct = readConfig(process.env);
const problems = [
  remote.ok ? "" : remote.error,
  ct.ok ? "" : ct.error,
  ct.ok && ct.config.loginToken === undefined
    ? "Configuration: CT_LOGIN_TOKEN is required for the remote server"
    : "",
].filter(Boolean);
if (!remote.ok || problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}

const { config } = remote;
const app = createApp({
  env: process.env,
  config,
  fetch,
  cacheDir: join(tmpdir(), "churchtools-mcp"),
});

/** The request body, or `undefined` when it is larger than `maxBodyBytes`. */
async function readBody(
  incoming: AsyncIterable<Buffer>,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > maxBodyBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
  const method = incoming.method ?? "GET";
  const body = await readBody(incoming);
  if (body === undefined) {
    outgoing.writeHead(413, { connection: "close" }).end();
    return;
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of [value ?? []].flat()) headers.append(name, item);
  }
  // The address comes from the configuration, never from the Host header.
  const url = new URL(incoming.url ?? "/", config.PUBLIC_URL);
  const request = new Request(url, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body.toString(),
  });
  const response = await app(request, incoming.socket.remoteAddress ?? "");
  const answer: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") answer[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) answer["set-cookie"] = cookies;
  outgoing.writeHead(response.status, answer);
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer((incoming, outgoing) => {
  serve(incoming, outgoing).catch(() => outgoing.destroy());
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.listen(config.PORT, "0.0.0.0");

// Fly stops a machine with SIGINT; finish what is running, then leave.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
  });
}
