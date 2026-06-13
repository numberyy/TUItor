import { expect, test } from "bun:test";
import { ItemBody, RUNCODE_VERSION, RunRequest, RunResult } from "../src/index";

// run_code schema tests (v0.2): the request and the structured result. The result is a text-bearing
// record (carries Provenance), and an unknown language / shape refuses at the seam.

test("a valid RunRequest parses; an unknown language refuses", () => {
  expect(RunRequest.parse({ source: "1", language: "js" }).language).toBe("js");
  expect(RunRequest.parse({ source: "1", language: "ts" }).language).toBe("ts");
  expect(() => RunRequest.parse({ source: "1", language: "py" })).toThrow();
});

test("a RunResult parses with output + value + provenance", () => {
  const r = RunResult.parse({
    version: RUNCODE_VERSION,
    ok: true,
    output: "hi",
    value: "3",
    truncated: false,
    provenance: { sessionId: "s", tainted: false },
  });
  expect(r.ok).toBe(true);
  expect(r.value).toBe("3");
});

test("a failed RunResult carries an error and no value", () => {
  const r = RunResult.parse({
    version: RUNCODE_VERSION,
    ok: false,
    output: "",
    error: "boom",
    truncated: false,
    provenance: { sessionId: "s", tainted: true },
  });
  expect(r.ok).toBe(false);
  expect(r.error).toBe("boom");
  expect(r.provenance.tainted).toBe(true);
});

test("the wrong RunResult version refuses", () => {
  expect(() =>
    RunResult.parse({
      version: 99,
      ok: true,
      output: "",
      truncated: false,
      provenance: { sessionId: "s", tainted: false },
    }),
  ).toThrow();
});

// --- Additive code_task body fields -------------------------------------------------------

test("a code_task body accepts the additive activity + region fields", () => {
  const body = ItemBody.parse({
    format: "code_task",
    starter: "console.log(2 + 3);",
    executionCheck: "true",
    activity: "predict_output",
    region: { start: 12, end: 13 },
  });
  expect(body.format).toBe("code_task");
  if (body.format === "code_task") {
    expect(body.activity).toBe("predict_output");
    expect(body.region).toEqual({ start: 12, end: 13 });
  }
});

test("a v0.1 code_task body (no activity/region) still parses (additive)", () => {
  const body = ItemBody.parse({ format: "code_task", executionCheck: "x === 1" });
  expect(body.format).toBe("code_task");
});

test("an unknown code activity refuses", () => {
  expect(() =>
    ItemBody.parse({ format: "code_task", executionCheck: "true", activity: "guess" }),
  ).toThrow();
});

test("a negative region bound refuses", () => {
  expect(() =>
    ItemBody.parse({ format: "code_task", executionCheck: "true", region: { start: -1, end: 3 } }),
  ).toThrow();
});
