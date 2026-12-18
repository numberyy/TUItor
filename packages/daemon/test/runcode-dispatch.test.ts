import { afterEach, expect, test } from "bun:test";
import { PROTOCOL_VERSION, type RunResult } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";

// run_code Dispatch route tests (v0.2). The route brokers the sandbox, journals like everything,
// and never throws — a guest fault is a structured RunResult on an ok response.

const dispatchers: Dispatch[] = [];
afterEach(() => {
  for (const d of dispatchers) d.disposeSandbox();
  dispatchers.length = 0;
});

function mk() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  dispatchers.push(d);
  return { db, d };
}

function runCode(
  d: Dispatch,
  source: string,
  language: "js" | "ts" = "js",
  session = "s",
  seed?: number,
) {
  return d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: "rc",
    caller: "renderer",
    method: "runCode",
    params: { source, language },
    context: { nowMs: 123, seed, session },
  });
}

test("runCode returns the captured output and value on an ok response", () => {
  const { d } = mk();
  const res = runCode(d, "console.log('hi'); 2 + 2");
  expect(res.result.outcome).toBe("ok");
  const value = (res.result as { value: RunResult }).value;
  expect(value.output).toBe("hi");
  expect(value.value).toBe("4");
});

test("a guest fault is a structured RunResult, not a Dispatch error", () => {
  const { d } = mk();
  const res = runCode(d, "throw new Error('x')");
  expect(res.result.outcome).toBe("ok");
  expect((res.result as { value: RunResult }).value.ok).toBe(false);
});

test("malformed params refuse", () => {
  const { d } = mk();
  const res = d.handle({
    protocolVersion: PROTOCOL_VERSION,
    callId: "rc",
    caller: "renderer",
    method: "runCode",
    params: { source: 5, language: "py" },
    context: { nowMs: 1, session: "s" },
  });
  expect(res.result.outcome).toBe("refusal");
});

test("the run is journaled (replay-visible)", () => {
  const { d } = mk();
  runCode(d, "1 + 1");
  const entries = d.journal.read("s");
  expect(entries.some((e) => e.request.method === "runCode")).toBe(true);
});

test("the run is deterministic under the injected seed (replay)", () => {
  const { d } = mk();
  const a = (runCode(d, "Math.random()", "js", "s", 99).result as { value: RunResult }).value;
  const b = (runCode(d, "Math.random()", "js", "s", 99).result as { value: RunResult }).value;
  expect(a.value).toBe(b.value);
});
