import { z } from "zod";

export const required = z
  .string("is missing")
  .refine((value) => value.trim() !== "", "is missing");

function hasNoCredentials(url: string): boolean {
  const parsed = URL.parse(url);
  return !parsed?.username && !parsed?.password;
}

const url = required
  .pipe(z.url({ protocol: /^https$/, error: "must be an https URL" }))
  .refine((url) => !/[?#]/.test(url), "must not contain a query or fragment")
  .refine(hasNoCredentials, "must not contain a username or password")
  .transform((url) => url.replace(/\/+$/, ""));

const passwordSchema = z.object({
  CT_URL: url,
  CT_USERNAME: required,
  CT_PASSWORD: required,
});

/** A personal login token: it goes into a header, so only characters a token has are allowed. */
const tokenSchema = z.object({
  CT_URL: url,
  CT_LOGIN_TOKEN: required
    .transform((token) => token.trim())
    .refine((token) => /^[A-Za-z0-9._~+/=-]+$/.test(token), "is malformed"),
});

/** Either a login token or a username with its password; the token wins when both are set. */
export type Config = { url: string } & (
  | { loginToken: string; username?: undefined; password?: undefined }
  | { loginToken?: undefined; username: string; password: string }
);

export type ConfigResult =
  { ok: true; config: Config } | { ok: false; error: string };

/** Error texts name the variable and never echo its value. */
export function readConfig(env: NodeJS.ProcessEnv): ConfigResult {
  // A .env saved with a byte order mark hands it on as part of its first key.
  const keys = Object.entries(env).map(
    ([key, value]): [string, string | undefined] => [
      key.replace(/^\uFEFF/, ""),
      value,
    ],
  );
  const vars = Object.fromEntries(keys);
  const withToken = vars.CT_LOGIN_TOKEN?.trim();
  const parsed = (withToken ? tokenSchema : passwordSchema).safeParse(vars);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(
      (issue) => `${String(issue.path[0])} ${issue.message}`,
    );
    return { ok: false, error: `Configuration: ${problems.join("; ")}` };
  }
  const data = parsed.data;
  if ("CT_LOGIN_TOKEN" in data) {
    return {
      ok: true,
      config: { url: data.CT_URL, loginToken: data.CT_LOGIN_TOKEN },
    };
  }
  return {
    ok: true,
    config: {
      url: data.CT_URL,
      username: data.CT_USERNAME,
      password: data.CT_PASSWORD,
    },
  };
}
