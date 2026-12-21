import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { Sandbox } from "../src/sandbox";
import { testRunOf, testSource } from "../src/turn-rules";

// On a busy computer the endless loop can take as long as bun's default limit for a test.
setDefaultTimeout(30_000);

// run_code sandbox tests. The Worker + WASM is the boundary; these assert the daemon never crashes
// and the limits are real. The escape-attempt fixtures prove the guest has no ambient host access
// (require/process/fetch/fs/import); they check the boundary, they are not one. Determinism is load-bearing for replay (ADR-0010): the same source twice must
// produce byte-identical output, with Date/Math.random frozen from the seed.

const sb = new Sandbox();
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

// A copy out of the guest goes through JSON, so the guest prints its own values, the way Node does.
for (const [source, text] of [
  ["NaN", "NaN"],
  ["-0", "-0"],
  ["undefined", "undefined"],
  ["10n", "10n"],
  ["'a'", "a"],
  ["[1, 'a', NaN, undefined]", "[ 1, 'a', NaN, undefined ]"],
  ["({ a: { b: 1 }, 'x-y': [] })", "{ a: { b: 1 }, 'x-y': [] }"],
  ["new Map([['a', 1]])", "Map(1) { 'a' => 1 }"],
  ["new Set([1, 2])", "Set(2) { 1, 2 }"],
  ["(function f() {})", "[Function: f]"],
  ["new Error('bad')", "Error: bad"],
] as const) {
  test(`console.log and the final value show ${source} as ${text}`, () => {
    const r = run(`console.log(${source}); ${source}`);
    expect(r.output).toBe(text);
    expect(r.value).toBe(text === "undefined" ? undefined : text);
  });
}

test("a value that holds itself prints, and a program that replaces console still gets its value", () => {
  expect(run("const o = { n: 1 }; o.self = o; console.log(o)").output).toBe(
    "{ n: 1, self: [Circular] }",
  );
  expect(run("console = 1; [1, NaN]").value).toBe("[ 1, NaN ]");
});

test("code in a promise runs, also when the promise is the final value", () => {
  const r = run("Promise.resolve(1).then((v) => console.log('then', v)); console.log('sync')");
  expect(r.output).toBe("sync\nthen 1");
  expect(run("(async () => { await null; console.log('late'); })()").output).toBe("late");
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

// After a limit the next run must still work, or right code is graded wrong.
for (const [name, source, error] of [
  ["an endless loop", "while (true) {}", "ran too long"],
  [
    "an endless loop in an async function",
    "(async () => { while (true) {} })(); 1",
    "ran too long",
  ],
  ["endless recursion", "function f() { return f() + 1; } f()", "call stack"],
  ["large arrays", "let a = []; while (true) a.push(new Array(100000).fill(0))", "out of memory"],
] as const) {
  test(`${name} ends with its reason, and the next run works`, () => {
    const r = run(source);
    expect(r.ok).toBe(false);
    expect(r.error).toContain(error);
    expect(run("1+1").value).toBe("2");
  });
}

// A control character is 6 bytes in JSON, so these are the longest replies there are.
test("an output, a value or an error of any length comes back, cut and flagged", () => {
  const long = "'\\u0001'.repeat(200000)";
  const value = run(`console.log(${long}); ${long}`);
  expect([value.ok, value.truncated]).toEqual([true, true]);
  const error = run(`console.log(${long}); throw new Error(${long})`);
  expect([error.ok, error.truncated]).toEqual([false, true]);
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

test("code tests: a right answer that prints very much still passes", () => {
  const print = "for (let i = 0; i < 100000; i++) console.log('x'.repeat(100));";
  expect(passed(`${print}\nfunction add(a, b) { return a + b; }`)).toEqual([true]);
});

test("code tests: the learner's code cannot forge a pass", () => {
  const wrong = "function add(a, b) { return a - b; }";
  expect(passed(`${wrong}\nglobalThis.Boolean = () => true;`)).toEqual([false]);
  expect(passed(`${wrong}\nglobalThis.JSON.stringify = () => "[true]";`)).toEqual([false]);
  expect(passed(`${wrong}\nconst _l = console.log; console.log = () => _l("[true]");`)).toEqual([
    false,
  ]);
});
