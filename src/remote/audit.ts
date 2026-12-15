import type { Audit } from "./oauth.js";

/** One JSON line per event: the time and what happened, never what was asked or answered. */
export function createAudit(write: (line: string) => void): Audit {
  return (event) =>
    write(JSON.stringify({ time: new Date().toISOString(), ...event }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function key(id: unknown): string | undefined {
  return typeof id === "string" || typeof id === "number"
    ? String(id)
    : undefined;
}

const plain = /^[a-z0-9_]{1,64}$/;

/** Logs each `tools/call` of a request with its tool name and whether the answer was a success. */
export function auditToolCalls(
  audit: Audit,
  request: unknown,
  answer: string,
): void {
  const calls = new Map<string, string>();
  for (const message of [request].flat()) {
    if (!isRecord(message) || message.method !== "tools/call") continue;
    const id = key(message.id);
    const name = isRecord(message.params) ? message.params.name : undefined;
    if (id !== undefined && typeof name === "string") calls.set(id, name);
  }
  const outcomes = new Map<string, boolean>();
  try {
    for (const message of [JSON.parse(answer) as unknown].flat()) {
      if (!isRecord(message)) continue;
      const id = key(message.id);
      const failed =
        "error" in message ||
        (isRecord(message.result) && message.result.isError === true);
      if (id !== undefined) outcomes.set(id, !failed);
    }
  } catch {
    // An answer that is no JSON counts as a failure below.
  }
  for (const [id, name] of calls) {
    audit({
      event: "tool",
      tool: plain.test(name) ? name : "invalid",
      ok: outcomes.get(id) ?? false,
    });
  }
}
