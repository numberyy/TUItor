import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { Sandbox } from "../src/sandbox";
import { testRunOf, testSource } from "../src/turn-rules";

// The resource-limit tests (memory cap, cycle budget) run a real WASM worker to a hard limit; under
// full-suite CPU contention that wall-clock can exceed bun's 5s DEFAULT per-test timeout, which would
// kill the test before the in-guest limit reports (it died at 5090ms in a stress run). Lift the file's
// default well above that — the happy path still returns in milliseconds; this only widens the ceiling.
setDefaultTimeout(30_000);

// run_code sandbox tests. The Worker + WASM is the boundary; these assert the daemon never crashes
// and the limits are real. The escape-attempt fixtures prove the guest has no ambient host access
// (require/process/fetch/fs/import); they check the boundary, they are not one. Determinism is load-bearing for replay (ADR-0010): the same source twice must
// produce byte-identical output, with Date/Math.random frozen from the seed.

// A generous worker deadline (vs the 10s production default): the resource-limit tests below assert
// the IN-GUEST cutoff ("interrupted" / "out of memory"), which under full-suite CPU contention can
// take longer in wall-clock to report than a starved 10s wait allows — widening the backstop lets the
// in-guest limit win the race deterministically without weakening what is asserted.
const sb = new Sandbox(60_000);
afterAll(() => sb.dispose());

const run = (source: string, language: "js" | "ts" = "js", seed = 7) =>
  sb.run({ source, language, seed });

test("captures console.log output and the final value", () => {
  const r = run("console.log('a'); console.log('b'); 1 + 2");
  expect(r.ok).toBe(true);
  expect(r.output).toBe("a\nb");
  expect(r.value).toBe("3");
  expect(r.truncated).toBe(false);
  expect(r.error).toBeUndefined();
});

test("a guest throw is a structured failure, not a Dispatch error", () => {
  const r = run("throw new Error('boom')");
  expect(r.ok).toBe(false);
  expect(r.error).toContain("boom");
  // The daemon survived — a second run still works.
  expect(run("1+1").value).toBe("2");
});

test("TS transpiles before entering the sandbox", () => {
  const r = run("const x: number = 21; console.log(x * 2); x as number", "ts");
  expect(r.ok).toBe(true);
  expect(r.output).toBe("42");
});

test("a TS transpile failure is a structured failure", () => {
  const r = run("const x: = ;", "ts");
  expect(r.ok).toBe(false);
  expect(r.error).toContain("transpile error");
});

// --- Escape attempts ---------------------------------------------------------------------
// Each host capability is absent/undefined in the guest: the WASM sandbox has no ambient host access.
for (const [name, source] of [
  ["require", "typeof require"],
  ["process", "typeof process"],
  ["fetch", "typeof fetch"],
  ["globalThis.process", "typeof globalThis.process"],
  ["import.meta", "typeof globalThis.Bun"],
] as const) {
  test(`escape attempt absent (accident class): ${name}`, () => {
    const r = run(source);
    expect(r.ok).toBe(true);
    expect(r.value).toBe("undefined");
  });
}

test("a dynamic import is unavailable in the guest", () => {
  // No module loader in the guest, so import() either is undefined or throws — either way the run
  // is structured, never a daemon crash.
  const r = run("typeof import");
  // `import` is a syntax keyword; `typeof import` is itself a parse error in the guest → ok:false.
  expect(r.ok === false || r.value === "undefined").toBe(true);
});

// --- Resource limits ----------------------------------------------------------------------

test("cycle budget cuts off a runaway loop (not the crash path)", () => {
  const r = run("while(true){}");
  expect(r.ok).toBe(false);
  // The structured interrupt, NOT the worker-timeout crash message — the in-guest budget wins.
  expect(r.error).toContain("interrupted");
  // The worker survived the cutoff and is reusable.
  expect(run("1+1").value).toBe("2");
});

test("memory cap stops unbounded allocation", () => {
  const r = run("let a=[]; while(true){ a.push(new Array(100000).fill(0)); }");
  expect(r.ok).toBe(false);
  expect(r.error).toContain("out of memory");
  expect(run("1+1").value).toBe("2");
});

test("output cap truncates and flags it", () => {
  const r = run("for(let i=0;i<100000;i++) console.log('x'.repeat(100));");
  expect(r.truncated).toBe(true);
  expect(Buffer.byteLength(r.output, "utf8")).toBeLessThanOrEqual(64 * 1024);
});

// --- Determinism (replay; ADR-0010) -------------------------------------------------------

test("same source + seed produces byte-identical output (Date/random frozen)", () => {
  const src = "console.log(Date.now()); console.log(Math.random()); Math.random()";
  const a = run(src, "js", 42);
  const b = run(src, "js", 42);
  expect(a.output).toBe(b.output);
  expect(a.value).toBe(b.value);
  // Date.now is frozen to the seed; Math.random is a deterministic seeded stream.
  expect(a.output.split("\n")[0]).toBe("42");
});

test("a different seed changes the random stream but stays deterministic", () => {
  const src = "Math.random()";
  expect(run(src, "js", 1).value).not.toBe(run(src, "js", 2).value);
  expect(run(src, "js", 1).value).toBe(run(src, "js", 1).value);
});

test("the zero-arg Date constructor is frozen to the seed (new Date() does not read real time)", () => {
  // `new Date()` / `Date()` must read the seed instant, not the WASM clock — otherwise a guest using
  // the constructor (rather than Date.now()) produces non-deterministic output and breaks replay.
  const src = "console.log(new Date().getTime()); console.log(new Date().getTime())";
  const a = run(src, "js", 42);
  const b = run(src, "js", 42);
  expect(a.output).toBe(b.output);
  expect(a.output.split("\n")[0]).toBe("42");
});

test("an explicit-argument Date is preserved (new Date(ms) is untouched)", () => {
  expect(run("new Date(1000).getTime()", "js", 7).value).toBe("1000");
});

// A code question's tests run with the learner's code (turn-rules.ts testSource). The verdict rides the
// program's final value, computed with intrinsics captured before the learner's code runs, so code
// that replaces them or hijacks console.log cannot forge a pass.
const TESTS = ["add(2, 3) === 5"];
const passed = (code: string) => testRunOf(run(testSource(code, TESTS)), TESTS.length).passed;

test("code tests: a right answer passes, a wrong one fails", () => {
  expect(passed("function add(a, b) { return a + b; }")).toEqual([true]);
  expect(passed("function add(a, b) { return a - b; }")).toEqual([false]);
});

test("code tests: the learner's code cannot forge a pass", () => {
  const wrong = "function add(a, b) { return a - b; }";
  expect(passed(`${wrong}\nglobalThis.Boolean = () => true;`)).toEqual([false]);
  expect(passed(`${wrong}\nglobalThis.JSON.stringify = () => "[true]";`)).toEqual([false]);
  expect(passed(`${wrong}\nconst _l = console.log; console.log = () => _l("[true]");`)).toEqual([
    false,
  ]);
});
