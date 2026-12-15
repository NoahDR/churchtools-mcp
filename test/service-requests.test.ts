import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createServer } from "../src/server.js";
import { code, env, fakeFetch, json, loginAnswers } from "./fake-fetch.js";

const path = "/churchtools/api/persons/7/servicerequests";

/** A service request as GET /persons/{personId}/servicerequests answers it. */
function request(id: number, startDate: string, over: object = {}) {
  return {
    id,
    serviceId: 30,
    serviceName: "Sermon",
    index: null,
    agreed: false,
    isAccepted: false,
    isValid: true,
    comment: null,
    counter: 1,
    allowChat: true,
    event: { id: 100 + id, name: "Sunday gathering", startDate },
    meta: { createdDate: "2026-01-01T00:00:00Z", createdPerson: { id: 1 } },
    person: { title: "Anna Admin", domainIdentifier: "7" },
    personId: 7,
    permissions: null,
    requestedDate: "2026-01-01T00:00:00Z",
    requesterPerson: { title: "Paul Planner", domainIdentifier: "9" },
    requesterPersonId: 9,
    "@deprecated": { agreed: "isAccepted" },
    ...over,
  };
}

const past = request(1, "2026-12-14T08:00:00Z");
const todays = request(2, "2026-12-15T08:00:00Z", {
  isAccepted: true,
  agreed: true,
  comment: "gern",
});
const declined = request(3, "2026-12-20T08:00:00Z", { isValid: false });
const waiting = request(4, "2026-12-20T08:00:00Z");
const later = request(5, "2027-01-10T08:00:00Z");
const all = [past, todays, declined, waiting, later];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T10:00:00Z"));
});
afterEach(() => vi.useRealTimers());

async function list(args: object, data: unknown[] = all) {
  const { fetch, calls } = fakeFetch(...loginAnswers(), json({ data }));
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await createServer({ env, fetch }).connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  await client.callTool({ name: "ct_login", arguments: { code } });
  calls.splice(0);
  const result = await client.callTool({
    name: "ct_list_person_service_requests",
    arguments: { personId: 7, ...args },
  });
  const text = (result.content as { text: string }[])[0]?.text ?? "";
  return {
    isError: result.isError ?? false,
    text,
    ids: () =>
      (
        JSON.parse(text) as { serviceRequests: { id: number }[] }
      ).serviceRequests.map((r) => r.id),
    requests: calls.map((c) => `${c.method} ${c.path}`),
  };
}

test("without a range it lists from today on and asks ChurchTools for future requests only", async () => {
  const { ids, requests } = await list({});

  expect(ids()).toEqual([2, 3, 4, 5]);
  expect(requests).toEqual([`GET ${path}?only_future=true`]);
});

test("a range in the past reads every request and keeps from and to, both included", async () => {
  const { ids, requests } = await list({
    from: "2026-12-14",
    to: "2026-12-20",
  });

  expect(ids()).toEqual([1, 2, 3, 4]);
  expect(requests).toEqual([`GET ${path}`]);
});

test("open lists only valid requests that are not accepted yet", async () => {
  const { ids } = await list({ open: true });

  expect(ids()).toEqual([4, 5]);
});

test("each request is compact: no meta, person, permissions or deprecated aliases", async () => {
  const { text } = await list({ to: "2026-12-15" });

  expect(JSON.parse(text)).toEqual({
    serviceRequests: [
      {
        id: 2,
        event: {
          id: 102,
          name: "Sunday gathering",
          startDate: "2026-12-15T08:00:00Z",
        },
        serviceId: 30,
        serviceName: "Sermon",
        index: null,
        isAccepted: true,
        isValid: true,
        comment: "gern",
        requesterName: "Paul Planner",
      },
    ],
  });
});

test("odd records stay readable: [] objects, agreed only, no start date", async () => {
  const odd = request(6, "2026-12-16T08:00:00Z", {
    isAccepted: undefined,
    agreed: true,
    requesterPerson: [],
    event: { id: 106, name: "Odd", startDate: "2026-12-16T08:00:00Z" },
  });
  const noDate = request(7, "", { event: [] });
  const { ids, text } = await list({}, [odd, noDate]);

  expect(ids()).toEqual([6]);
  expect(text).toContain('"isAccepted":true');
});

test.each([
  { from: "2026-12-20", to: "2026-12-14" },
  { from: "15.12.2026" },
  { to: "2026-02-30" },
  { open: "yes" },
])("rejects %j without a request", async (args) => {
  const { isError, requests } = await list(args);

  expect(isError).toBe(true);
  expect(requests).toEqual([]);
});
