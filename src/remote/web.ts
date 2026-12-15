/** Small helpers shared by the OAuth and MCP routes: answers, cookies and bounded reads. */

const securityHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  // same-origin, not no-referrer: with no-referrer the browser sends `Origin: null` on the consent form, and the CSRF check rejects it.
  "referrer-policy": "same-origin",
  "strict-transport-security": "max-age=31536000",
};

export function reply(
  body: BodyInit | null,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...securityHeaders, ...headers },
  });
}

export function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return reply(JSON.stringify(body), status, {
    "content-type": "application/json",
    ...headers,
  });
}

const escapes: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => escapes[char] ?? char);
}

/** A page that nothing may frame, load or run code from. */
export function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}code{word-break:break-all}button{font:inherit;padding:.6rem 1.2rem}</style></head><body>${body}</body></html>`;
  return reply(html, status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "x-frame-options": "DENY",
  });
}

export function cookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}

export function cookieOf(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
}

/** The body as text; a body above `maxBytes`, declared or read, is `undefined`. */
export async function readText(
  request: Request,
  maxBytes: number,
): Promise<string | undefined> {
  if (Number(request.headers.get("content-length")) > maxBytes) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
