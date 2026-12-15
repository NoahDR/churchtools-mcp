import { expect, test } from "vitest";
import { createSession } from "../src/ct/session.js";
import { fakeFetch, json } from "./fake-fetch.js";

const token = "ct-L0gin-T0ken-S3cret";
const env = {
  CT_URL: "https://example.org/churchtools",
  CT_LOGIN_TOKEN: token,
};
const whoami = () =>
  json({ data: { id: 7, firstName: "Anna", lastName: "Admin" } });

test("the first call logs in with the token: no password, no 2FA, one header", async () => {
  const { fetch, calls } = fakeFetch(
    whoami(),
    json({ data: "csrf" }),
    json({ data: [] }),
  );
  const session = createSession({ env, fetch });

  await session.use((client) => client.request("GET", "/persons"));

  expect(calls.map((call) => call.path.split("?")[0])).toEqual([
    "/churchtools/api/whoami",
    "/churchtools/api/csrftoken",
    "/churchtools/api/persons",
  ]);
  for (const call of calls) {
    expect(call.headers.get("authorization")).toBe(`Login ${token}`);
  }
  expect(session.state()).toMatchObject({ state: "ready", personId: 7 });
});

test("a later call reuses the session", async () => {
  const { fetch, calls } = fakeFetch(
    whoami(),
    json({ data: "csrf" }),
    json({}),
    json({}),
  );
  const session = createSession({ env, fetch });

  await session.use((client) => client.request("GET", "/a"));
  await session.use((client) => client.request("GET", "/b"));

  expect(calls).toHaveLength(4);
});

test("a rejected token says so, never shows the token and tries again on the next call", async () => {
  const { fetch, calls } = fakeFetch(
    json({ message: `Not allowed ${token}` }, { status: 401 }),
    whoami(),
    json({ data: "csrf" }),
    json({}),
  );
  const session = createSession({ env, fetch });

  const error = await session
    .use((client) => client.request("GET", "/persons"))
    .catch((e: unknown) => e as Error);
  await session.use((client) => client.request("GET", "/persons"));

  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("CT_LOGIN_TOKEN");
  expect((error as Error).message).not.toContain(token);
  expect(calls).toHaveLength(4);
});

test("a token revoked later logs the session out", async () => {
  const { fetch } = fakeFetch(
    whoami(),
    json({ data: "csrf" }),
    json({ message: "no" }, { status: 401 }),
  );
  const session = createSession({ env, fetch });

  const error = await session
    .use((client) => client.request("GET", "/persons"))
    .catch((e: unknown) => e as Error);

  expect((error as Error).message).toContain("CT_LOGIN_TOKEN");
  expect(session.state()).toEqual({ state: "logged_out" });
});

test("ct_login with a token reconnects and asks for no login request", async () => {
  const { fetch, calls } = fakeFetch(whoami(), json({ data: "csrf" }));
  const session = createSession({ env, fetch });

  const state = await session.login("000000");

  expect(state).toMatchObject({ state: "ready" });
  expect(calls.some((call) => call.path.includes("/login"))).toBe(false);
});

test("parallel first calls log in once", async () => {
  const { fetch, calls } = fakeFetch(
    whoami(),
    json({ data: "csrf" }),
    json({}),
    json({}),
  );
  const session = createSession({ env, fetch });

  await Promise.all([
    session.use((client) => client.request("GET", "/a")),
    session.use((client) => client.request("GET", "/b")),
  ]);

  expect(calls.filter((call) => call.path.includes("/whoami"))).toHaveLength(1);
});
