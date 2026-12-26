import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import type { RunResult } from "@tuitor/schemas";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSContext,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

// The QuickJS sandbox worker. This file runs on a Worker thread —
// the real WASM boundary. The daemon's sandbox driver (sandbox.ts) blocks synchronously on this
// worker via a SharedArrayBuffer + Atomics, so Dispatch stays one synchronous seam while guest
// code runs off the main thread behind a WASM wall.
//
// HONESTY: the Worker + WASM is the isolation boundary. The resource limits below (cycle budget,
// time limit, memory cap, text cap) are resource HYGIENE — they keep a runaway guest from wedging the
// daemon — not an added security boundary. run_code executes learner- and tutor-supplied source;
// the trust story is the WASM sandbox itself, which has no ambient host access (no
// require/process/fetch/fs — verified by the escape-attempt fixtures), plus the daemon never
// granting the guest any host handle.

// Resource hygiene caps. Each is a hygiene knob, not a security boundary (see header).
// QuickJS calls the interrupt handler once per 10,000 loop steps or function calls. The cycle budget
// ends an empty endless loop in about 1 s. It says nothing about time: a step that prints, sorts or
// grows a string costs far more, so the time limit ends those. Neither can stop one long native call
// in the middle; for that the driver has its own, longer wait.
const CYCLE_BUDGET = 25_000;
const TIME_LIMIT_MS = 5_000;
const TOO_LONG = "the code ran too long and was stopped; look for a loop that does not end";
// The size of the guest's WASM memory, in pages of 64 KiB: 128 MiB at most. QuickJS has a memory limit
// of its own, but in WASM it counts 8 bytes for each block, whatever the size of the block.
const MIN_MEMORY_PAGES = 256;
const MAX_MEMORY_PAGES = 2048;
const PAGE_BYTES = 64 * 1024;
// The longest output, value or error that goes back, in characters. The driver's buffer is sized to it.
const TEXT_CAP = 64 * 1024;

type RunMessage = { sab: SharedArrayBuffer; source: string; seed: number };
type Run = Pick<RunResult, "output" | "value" | "error">;

// Deterministic guest environment (ADR-0010 replay): Date and Math.random are stubbed from the
// injected seed so the same source produces the same output on replay. Date.now returns the fixed
// seed; the Date constructor reads the fixed instant for the zero-arg forms (`Date()` / `new
// Date()`), while every explicit-argument form (`new Date(ms)`, `new Date(y, m, ...)`) is preserved
// — only "now" is frozen. Math.random is a seeded LCG. Without this a guest reading the clock or
// randomness would diverge on every replay and break verification.
function determinismPrelude(seed: number): string {
  return `(function(){
    var FIXED = ${seed};
    var _RealDate = Date;
    function _D(){
      // new Date() / Date() with no args reads "now" — pin it to the seed. Any explicit args
      // (ms epoch, ISO string, or component form) fall through to the real constructor unchanged,
      // applied positionally so a single-arg call stays the ms/string form and never the broken
      // component form.
      var a = arguments.length === 0 ? [FIXED] : Array.prototype.slice.call(arguments);
      return new (Function.prototype.bind.apply(_RealDate, [null].concat(a)))();
    }
    _D.prototype = _RealDate.prototype;
    _D.now = function(){ return FIXED; };
    _D.parse = _RealDate.parse;
    _D.UTC = _RealDate.UTC;
    Date = _D;
    var _s = (FIXED >>> 0) || 1;
    Math.random = function(){ _s = (Math.imul(_s, 1664525) + 1013904223) >>> 0; return _s / 4294967296; };
  })();`;
}

// A value as text, made inside the guest the way Node prints it: a copy out of the guest goes through
// JSON, which has no NaN, undefined, BigInt, Map or Set. Given the host's print function, it installs
// console.log and returns itself, so a program that replaces console cannot change how its value shows.
const PRINTER = `(function (emit) {
  function list(items) { return items.length ? " " + items.join(", ") + " " : ""; }
  function show(v, depth, seen) {
    if (typeof v === "string") return depth === 0 ? v : "'" + v.replace(/'/g, "\\\\'") + "'";
    if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
    if (typeof v === "bigint") return v + "n";
    if (typeof v === "symbol") return v.toString();
    if (typeof v === "function") return "[Function: " + (v.name || "(anonymous)") + "]";
    if (v === undefined || v === null) return String(v);
    if (seen.indexOf(v) >= 0) return "[Circular]";
    if (depth > 3) return Array.isArray(v) ? "[Array]" : "[Object]";
    var inner = function (x) { return show(x, depth + 1, seen.concat([v])); };
    if (v instanceof Error) return v.name + ": " + v.message;
    if (v instanceof Date) return isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
    if (v instanceof RegExp) return String(v);
    if (v instanceof Promise) return "Promise {}";
    if (v instanceof Map) {
      return "Map(" + v.size + ") {" + list(Array.from(v, function (e) { return inner(e[0]) + " => " + inner(e[1]); })) + "}";
    }
    if (v instanceof Set) return "Set(" + v.size + ") {" + list(Array.from(v, inner)) + "}";
    if (Array.isArray(v)) return "[" + list(Array.from(v, inner)) + "]";
    return "{" + list(Object.keys(v).map(function (k) {
      return (/^[A-Za-z_$][\\w$]*$/.test(k) ? k : "'" + k + "'") + ": " + inner(v[k]);
    })) + "}";
  }
  function shown(v) { return show(v, 0, []); }
  globalThis.console = { log: function () { emit(Array.prototype.map.call(arguments, shown).join(" ")); } };
  return shown;
})`;

// Install console.log, which appends to a host-side buffer, and return the guest's print function. A
// program that prints past the cap runs on, because its value still counts; the reply is cut to size at
// the end.
function installConsole(vm: QuickJSContext, buf: { text: string }): QuickJSHandle {
  const emit = vm.newFunction("emit", (line) => {
    if (buf.text.length > TEXT_CAP) return;
    const text = vm.getString(line);
    buf.text = buf.text.length === 0 ? text : `${buf.text}\n${text}`;
  });
  const install = vm.unwrapResult(vm.evalCode(PRINTER));
  return vm.unwrapResult(vm.callFunction(install, vm.undefined, emit));
}

// Each run gets a WASM instance of its own (about 10 ms), and nothing in it is disposed. After a run that
// hit a limit, or whose memory grew in a promise, QuickJS cannot free its runtime: it aborts, and the
// instance is of no use after that.
async function runOne(source: string, seed: number): Promise<Run> {
  const buf = { text: "" };
  const wasmMemory = new WebAssembly.Memory({
    initial: MIN_MEMORY_PAGES,
    maximum: MAX_MEMORY_PAGES,
  });
  // A stopped async function only rejects its promise, so the error alone does not show a stop.
  let tooLong = false;
  let error: string;
  try {
    const QuickJS = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory }));
    const runtime = QuickJS.newRuntime();
    const vm = runtime.newContext();
    const shown = installConsole(vm, buf);
    vm.unwrapResult(vm.evalCode(determinismPrelude(seed)));
    const end = Date.now() + TIME_LIMIT_MS;
    let cycles = 0;
    runtime.setInterruptHandler(() => {
      tooLong ||= ++cycles > CYCLE_BUDGET || Date.now() > end;
      return tooLong;
    });
    const result = vm.evalCode(source);
    const jobs = result.error ? result : runtime.executePendingJobs();
    if (!jobs.error && !tooLong) {
      const value = result.unwrap();
      if (vm.typeof(value) === "undefined") return { output: buf.text };
      return {
        output: buf.text,
        value: vm.getString(vm.unwrapResult(vm.callFunction(shown, vm.undefined, value))),
      };
    }
    const dumped = vm.dump(jobs.error ?? result.unwrap());
    error = String(dumped?.message ?? dumped);
  } catch (e) {
    // The instance itself failed, most often on calls that are nested too deep.
    error = (e as Error).message;
  }
  // QuickJS has no words for a full memory: it throws null or an empty error, or it crashes. The memory
  // grows in steps of 5% or more, so it can stay a little below its maximum.
  const full = wasmMemory.buffer.byteLength > 0.9 * MAX_MEMORY_PAGES * PAGE_BYTES;
  if (tooLong) error = TOO_LONG;
  else if (full) error = "out of memory";
  return { output: buf.text, error };
}

self.onmessage = async (e: MessageEvent<RunMessage>): Promise<void> => {
  const { sab, source, seed } = e.data;
  const run = await runOne(source, seed);
  const outcome: Omit<RunResult, "version"> = {
    ok: run.error === undefined,
    output: run.output.slice(0, TEXT_CAP),
    value: run.value?.slice(0, TEXT_CAP),
    error: run.error?.slice(0, TEXT_CAP),
    truncated: [run.output, run.value, run.error].some((t) => (t?.length ?? 0) > TEXT_CAP),
  };
  // Hand the result back over the SharedArrayBuffer: write the JSON bytes after a 2-int header
  // (index 0 = ready flag, index 1 = byte length), then notify the blocked driver.
  const encoded = new TextEncoder().encode(JSON.stringify(outcome));
  const header = new Int32Array(sab, 0, 2);
  new Uint8Array(sab, HEADER_BYTES).set(encoded);
  Atomics.store(header, 1, encoded.length);
  Atomics.store(header, 0, 1);
  Atomics.notify(header, 0);
};

// The SharedArrayBuffer layout: a 2-int (8-byte) header followed by the JSON payload bytes.
// Shared with the driver in sandbox.ts; kept here next to the writer that produces it.
const HEADER_BYTES = 8;
