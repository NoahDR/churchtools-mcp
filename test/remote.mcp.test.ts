import { expect, test } from "vitest";
import { json } from "./fake-fetch.js";
import {
  accessToken,
  loginToken,
  makeApp,
  rpc,
  secrets,
  toolNames,
} from "./remote-fixture.js";

const readTools = [
  "ct_get_appointment",
  "ct_get_event",
  "ct_get_group",
  "ct_get_person",
  "ct_list_appointments",
  "ct_list_calendars",
  "ct_list_events",
  "ct_list_group_members",
  "ct_list_services",
  "ct_search_groups",
  "ct_search_persons",
  "ct_status",
];

async function call(
  app: ReturnType<typeof makeApp>,
  name: string,
  args: object = {},
) {
  const response = await rpc(app, accessToken(), {
    method: "tools/call",
    params: { name, arguments: args },
  });
  const { result } = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[] };
  };
  return { isError: result.isError ?? false, text: result.content[0]?.text };
}

/** A tool name that only reads: get, list, search or check, and ct_status. */
const reading = /^ct_(get|list|search|check)_|^ct_status$/;

test("read-only mode offers the reading tools and nothing else", async () => {
  const names = await toolNames(makeApp());
  const all = await toolNames(makeApp({ CT_READONLY: "false" }));

  expect(names).toEqual(expect.arrayContaining(readTools));
  expect(names.filter((name) => !reading.test(name))).toEqual([]);
  expect(names).toEqual(all.filter((name) => reading.test(name)));
});

test("CT_READONLY=false adds the writing tools, still no login and no generic API", async () => {
  const names = await toolNames(makeApp({ CT_READONLY: "false" }));

  expect(names).toEqual(
    expect.arrayContaining([
      ...readTools,
      "ct_create_person",
      "ct_execute_plan",
    ]),
  );
  expect(names).not.toContain("ct_login");
  expect(names).not.toContain("ct_api_request");
  expect(names).not.toContain("ct_search_api");
});

test("with CT_READONLY=false every tool that does not only read says it writes nothing, except ct_execute_plan", async () => {
  const app = makeApp({ CT_READONLY: "false" });
  const listed = await rpc(app, accessToken(), { method: "tools/list" });
  const { result } = (await listed.json()) as {
    result: {
      tools: {
        name: string;
        description: string;
        annotations: { readOnlyHint?: boolean };
      }[];
    };
  };

  const writing = result.tools.filter(
    (tool) => tool.annotations.readOnlyHint !== true,
  );
  expect(writing.length).toBeGreaterThan(50);
  expect(
    writing
      .filter((tool) => !tool.description.startsWith("Writes nothing"))
      .map((tool) => tool.name),
  ).toEqual(["ct_execute_plan"]);
  expect(app.calls).toHaveLength(0);
});

test("with CT_READONLY=false a write tool only reads and returns a plan; ct_execute_plan writes", async () => {
  const person = { id: 12, firstName: "Anna", lastName: "Admin" };
  const app = makeApp(
    { CT_READONLY: "false" },
    json({ data: { id: 7, firstName: "Anna", lastName: "Admin" } }),
    json({ data: "csrf" }),
    json({ data: person }),
    json({ data: person }),
    new Response(null, { status: 204 }),
  );
  const writes = () => app.calls.filter((c) => c.method !== "GET");

  const planned = await call(app, "ct_delete_person", { personId: 12 });

  expect(planned.isError, planned.text).toBe(false);
  expect(writes()).toEqual([]);
  const { token } = JSON.parse(planned.text ?? "") as { token: string };

  const executed = await call(app, "ct_execute_plan", { token });

  expect(executed.isError, executed.text).toBe(false);
  expect(writes().map((c) => `${c.method} ${c.path}`)).toEqual([
    "DELETE /churchtools/api/persons/12",
  ]);
});

test("CT_REMOTE_GENERIC_API=true adds the generic tools, and ct_api_request only reads", async () => {
  const app = makeApp({ CT_REMOTE_GENERIC_API: "true" });

  const names = await toolNames(app);
  const listed = await rpc(app, accessToken(), { method: "tools/list" });
  const { result } = (await listed.json()) as {
    result: {
      tools: {
        name: string;
        annotations: { readOnlyHint: boolean };
        inputSchema: { properties: { method: unknown } };
      }[];
    };
  };
  const request = result.tools.find((tool) => tool.name === "ct_api_request");

  expect(names).toEqual(
    [
      ...(await toolNames(makeApp())),
      "ct_api_request",
      "ct_get_operation",
      "ct_search_api",
    ].sort(),
  );
  expect(request?.annotations.readOnlyHint).toBe(true);
  expect(JSON.stringify(request?.inputSchema.properties.method)).not.toContain(
    "POST",
  );
});

test.each([
  ["a POST", { method: "POST", path: "/persons", body: {} }],
  ["a DELETE", { method: "DELETE", path: "/persons/1" }],
  [
    "an absolute URL",
    { method: "GET", path: "https://evil.example/api/persons" },
  ],
  [
    "a protocol-relative URL",
    { method: "GET", path: "//evil.example/persons" },
  ],
  ["a path without a leading slash", { method: "GET", path: "persons/12" }],
  ["a parent directory", { method: "GET", path: "/persons/../logout" }],
  ["an encoded parent directory", { method: "GET", path: "/persons/%2e%2e/x" }],
  ["a query in the path", { method: "GET", path: "/persons/12?x=1" }],
  ["a fragment in the path", { method: "GET", path: "/persons/12#x" }],
  ["a backslash", { method: "GET", path: "/persons\\12" }],
  ["a lower-case method", { method: "get", path: "/persons/12" }],
])("ct_api_request refuses %s before any request", async (_, args) => {
  const app = makeApp({ CT_REMOTE_GENERIC_API: "true" });

  const { isError } = await call(app, "ct_api_request", args);

  expect(isError).toBe(true);
  expect(app.calls).toHaveLength(0);
});

test("a plain GET path reaches ChurchTools with the login token", async () => {
  const app = makeApp(
    { CT_REMOTE_GENERIC_API: "true" },
    json({ data: { id: 7, firstName: "Anna", lastName: "Admin" } }),
    json({ data: "csrf" }),
    new Error("stop"),
  );

  const { isError } = await call(app, "ct_api_request", {
    method: "GET",
    path: "/persons/12",
  });

  expect(isError).toBe(true);
  expect(app.calls[0]?.path).toBe(
    "/churchtools/api/whoami?only_allow_authenticated=true",
  );
  for (const call of app.calls) {
    expect(call.headers.get("authorization")).toBe(`Login ${loginToken}`);
  }
});

test("ct_status logs in by token and shows the user", async () => {
  const app = makeApp(
    {},
    json({ data: { id: 7, firstName: "Anna", lastName: "Admin" } }),
    json({ data: "csrf" }),
    json({ version: "3.137.1", build: "1", siteName: "Church" }),
  );

  const { isError, text } = await call(app, "ct_status");

  expect(isError).toBe(false);
  expect(JSON.parse(text ?? "")).toMatchObject({ state: "ready", personId: 7 });
});

test("the audit log has one line per tool call, with name and outcome only", async () => {
  const app = makeApp({}, new Error("down"));

  await call(app, "ct_search_persons", { query: "Secret Name" });

  const tool = app.lines.map(
    (line) => JSON.parse(line) as Record<string, unknown>,
  );
  expect(tool).toEqual([
    {
      time: expect.any(String) as unknown,
      event: "tool",
      tool: "ct_search_persons",
      ok: false,
    },
  ]);
  const text = app.lines.join("\n");
  expect(text).not.toContain("Secret Name");
  for (const secret of secrets) expect(text).not.toContain(secret);
});

test("a rejected token is logged without the token", async () => {
  const app = makeApp();

  await rpc(app, "bad.token.value", { method: "tools/list" });

  expect(app.lines).toHaveLength(1);
  expect(app.lines[0]).toContain("mcp_unauthorized");
  expect(app.lines[0]).not.toContain("bad.token.value");
});
