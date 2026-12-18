import { expect, test } from "bun:test";
import { RUNCODE_VERSION, RunRequest, RunResult } from "../src/index";

// run_code schema tests: the request and the structured result. An unknown language / shape refuses
// at the seam.

test("a valid RunRequest parses; an unknown language refuses", () => {
  expect(RunRequest.parse({ source: "1", language: "js" }).language).toBe("js");
  expect(RunRequest.parse({ source: "1", language: "ts" }).language).toBe("ts");
  expect(() => RunRequest.parse({ source: "1", language: "py" })).toThrow();
});

test("a RunResult parses with output + value", () => {
  const r = RunResult.parse({
    version: RUNCODE_VERSION,
    ok: true,
    output: "hi",
    value: "3",
    truncated: false,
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
  });
  expect(r.ok).toBe(false);
  expect(r.error).toBe("boom");
});

test("the wrong RunResult version refuses", () => {
  expect(() =>
    RunResult.parse({
      version: 99,
      ok: true,
      output: "",
      truncated: false,
    }),
  ).toThrow();
});
