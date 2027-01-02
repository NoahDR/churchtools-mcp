import { z } from "zod";
import { required } from "../config.js";

const publicUrl = required
  .pipe(z.url({ protocol: /^https$/, error: "must be an https URL" }))
  .refine(
    (url) => URL.parse(url)?.pathname === "/" && !/[?#@]/.test(url),
    "must be an origin without path, query or credentials",
  )
  .transform((url) => url.replace(/\/+$/, ""));

// Opt in to one exact ChatGPT callback, never a hostname or wildcard.
const chatgptRedirectUri = z
  .string()
  .refine(
    (uri) =>
      uri === uri.trim() &&
      /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]+)$/.test(
        uri,
      ),
    "must be the exact HTTPS OAuth callback shown by ChatGPT",
  );

// A further client may opt in to one literal, canonical HTTPS callback.
// This is an operator-controlled trust decision, not a dynamic registration.
const extraRedirectUri = z.string().refine((uri) => {
  const url = URL.parse(uri);
  return (
    url !== null &&
    url.protocol === "https:" &&
    uri === url.href &&
    url.username === "" &&
    url.password === "" &&
    !/[\s*?#\\]/.test(uri) &&
    ![...uri].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    )
  );
}, "must be one exact canonical HTTPS OAuth callback without query, fragment, credentials or wildcard");

const bool = (fallback: boolean) =>
  z
    .enum(["true", "false"], "must be true or false")
    .default(fallback ? "true" : "false")
    .transform((value) => value === "true");

const envSchema = z.object({
  PUBLIC_URL: publicUrl,
  OAUTH_CLIENT_ID: required,
  OAUTH_CHATGPT_REDIRECT_URI: chatgptRedirectUri.optional(),
  OAUTH_EXTRA_REDIRECT_URI: extraRedirectUri.optional(),
  OAUTH_ENABLE_GROK_REDIRECTS: bool(false),
  OAUTH_CLIENT_SECRET: required.refine(
    (secret) => Buffer.byteLength(secret) >= 32,
    "must be at least 32 bytes",
  ),
  GITHUB_CLIENT_ID: required,
  GITHUB_CLIENT_SECRET: required,
  ALLOWED_GITHUB_IDS: required
    .transform((list) => list.split(",").map((id) => id.trim()))
    .refine(
      (ids) => ids.every((id) => /^[1-9]\d{0,15}$/.test(id)),
      "must be comma-separated numeric GitHub user ids",
    )
    .transform((ids) => new Set(ids)),
  JWT_SECRET: required.refine(
    (secret) => Buffer.byteLength(secret) >= 32,
    "must be at least 32 bytes",
  ),
  TOKEN_EPOCH: z
    .string()
    .regex(/^\d{1,9}$/, "must be a whole number")
    .default("1"),
  CT_READONLY: bool(true),
  CT_REMOTE_GENERIC_API: bool(false),
  PORT: z.coerce
    .number("must be a port")
    .int()
    .min(1, "must be a port")
    .max(65535, "must be a port")
    .default(8080),
});

export type RemoteConfig = z.infer<typeof envSchema>;

export type RemoteConfigResult =
  { ok: true; config: RemoteConfig } | { ok: false; error: string };

/** Error texts name the variable and never echo its value. */
export function readRemoteConfig(env: NodeJS.ProcessEnv): RemoteConfigResult {
  const parsed = envSchema.safeParse(env);
  if (parsed.success) return { ok: true, config: parsed.data };
  const problems = parsed.error.issues.map(
    (issue) => `${String(issue.path[0])} ${issue.message}`,
  );
  return { ok: false, error: `Configuration: ${problems.join("; ")}` };
}
