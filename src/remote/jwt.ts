import { createHmac, timingSafeEqual } from "node:crypto";

export type Claims = Record<string, unknown>;

/** The one header this server signs and accepts: the algorithm is fixed, never read from a token. */
const header = Buffer.from(
  JSON.stringify({ alg: "HS256", typ: "JWT" }),
).toString("base64url");

function sign(input: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(input).digest();
}

export function signJwt(claims: Claims, secret: string): string {
  const body = `${header}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
  return `${body}.${sign(body, secret).toString("base64url")}`;
}

/** The claims of an HS256 token with a valid signature that has not expired; anything else is undefined. */
export function verifyJwt(
  token: string,
  secret: string,
  now = Date.now(),
): Claims | undefined {
  const [head, payload, signature, ...rest] = token.split(".");
  if (head !== header || !payload || !signature || rest.length > 0) return;
  const expected = sign(`${head}.${payload}`, secret);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return;
  }
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, "base64url").toString(),
    );
    if (typeof claims !== "object" || claims === null) return;
    const { exp } = claims as Claims;
    if (typeof exp !== "number" || exp * 1000 <= now) return;
    return claims as Claims;
  } catch {
    return;
  }
}
