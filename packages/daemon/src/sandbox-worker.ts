import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSContext } from "quickjs-emscripten-core";

// The QuickJS sandbox worker (v0.2; ADR-0020 placement). This file runs on a Worker thread —
// the real WASM boundary. The daemon's sandbox driver (sandbox.ts) blocks synchronously on this
// worker via a SharedArrayBuffer + Atomics, so Dispatch stays one synchronous seam while guest
// code runs off the main thread behind a WASM wall.
//
// HONESTY (CONTEXT: PluginHost / Taint): the Worker + WASM is the isolation boundary. The
// resource limits below (cycle budget, memory cap, output cap) are resource HYGIENE — they keep
// a runaway guest from wedging the daemon — not an added security boundary. run_code executes
// learner/agent-supplied source, never library-blessed code; the trust story is the WASM
// sandbox itself, which has no ambient host access (no require/process/fetch/fs — verified by
// the escape-attempt fixtures), plus the daemon never granting the guest any host handle.

// Resource hygiene caps. Each is a hygiene knob, not a security boundary (see header).
// Interrupt-handler ticks before a runaway loop is cut off. A tick is one interrupt-handler
// invocation (QuickJS calls it periodically, not per source-statement), so this is a coarse
// budget. Measured cost is ~50µs/1000 ticks, so 25k ticks bounds a tight infinite loop to
// ~1.3s of guest time — kept well under the 10s driver worker timeout (even several-fold slower
// under load stays clear) so a runaway always hits THIS structured cutoff, never the crash path.
const CYCLE_BUDGET = 25_000;
const MEMORY_LIMIT_BYTES = 16 * 1024 * 1024; // QuickJS heap ceiling for one run
const OUTPUT_CAP_BYTES = 64 * 1024; // console.log capture ceiling; past it output truncates

type RunMessage = { sab: SharedArrayBuffer; source: string; seed: number };
type RunOutcome = {
  ok: boolean;
  output: string;
  value?: string;
  error?: string;
  truncated: boolean;
};

// The module loads once (async) on the worker thread; the first run awaits it. Subsequent runs
// reuse the loaded module — a long-lived worker, one WASM instance.
const modulePromise = newQuickJSWASMModuleFromVariant(variant);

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

// Install a console.log shim that appends to a host-side buffer, capped at OUTPUT_CAP_BYTES.
// Returns the buffer ref so the driver can read it after the run.
function installConsole(vm: QuickJSContext, buf: { text: string; truncated: boolean }): void {
  const logFn = vm.newFunction("log", (...args) => {
    const line = args
      .map((a) => {
        const dumped = vm.dump(a);
        return typeof dumped === "string" ? dumped : JSON.stringify(dumped);
      })
      .join(" ");
    if (buf.truncated) return;
    const next = buf.text.length === 0 ? line : `${buf.text}\n${line}`;
    if (Buffer.byteLength(next, "utf8") > OUTPUT_CAP_BYTES) {
      buf.truncated = true;
      // Clip to the cap on a byte boundary; the truncation flag carries the rest of the story.
      buf.text = Buffer.from(next, "utf8").subarray(0, OUTPUT_CAP_BYTES).toString("utf8");
      return;
    }
    buf.text = next;
  });
  const con = vm.newObject();
  vm.setProp(con, "log", logFn);
  vm.setProp(vm.global, "console", con);
  con.dispose();
  logFn.dispose();
}

function runOne(QuickJS: Awaited<typeof modulePromise>, source: string, seed: number): RunOutcome {
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  let cycles = 0;
  runtime.setInterruptHandler(() => ++cycles > CYCLE_BUDGET);
  const vm = runtime.newContext();
  const buf = { text: "", truncated: false };
  try {
    installConsole(vm, buf);
    vm.unwrapResult(vm.evalCode(determinismPrelude(seed))).dispose();
    const result = vm.evalCode(source);
    if (result.error) {
      const dumped = vm.dump(result.error);
      result.error.dispose();
      const message =
        dumped && typeof dumped === "object" && "message" in dumped
          ? String((dumped as { message: unknown }).message)
          : String(dumped);
      return { ok: false, output: buf.text, error: message, truncated: buf.truncated };
    }
    const value = vm.dump(result.value);
    result.value.dispose();
    const valueStr =
      value === undefined ? undefined : typeof value === "string" ? value : JSON.stringify(value);
    return { ok: true, output: buf.text, value: valueStr, truncated: buf.truncated };
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

self.onmessage = async (e: MessageEvent<RunMessage>): Promise<void> => {
  const { sab, source, seed } = e.data;
  let outcome: RunOutcome;
  try {
    const QuickJS = await modulePromise;
    outcome = runOne(QuickJS, source, seed);
  } catch (err) {
    // A limit hit (memory ceiling, interrupt) surfaces here as a thrown QuickJS error; a real
    // worker crash (segfault, OOM past the JS heap) never reaches this line and the driver's
    // Atomics.wait times out instead. Either way the daemon gets a structured failure, never a
    // crash — the degradation ladder lands on text.
    outcome = {
      ok: false,
      output: "",
      error: (err as Error).message,
      truncated: false,
    };
  }
  // Hand the result back over the SharedArrayBuffer: write the JSON bytes after a 2-int header
  // (index 0 = ready flag, index 1 = byte length), then notify the blocked driver.
  const encoded = new TextEncoder().encode(JSON.stringify(outcome));
  const header = new Int32Array(sab, 0, 2);
  new Uint8Array(sab, HEADER_BYTES).set(encoded.subarray(0, sab.byteLength - HEADER_BYTES));
  Atomics.store(header, 1, Math.min(encoded.length, sab.byteLength - HEADER_BYTES));
  Atomics.store(header, 0, 1);
  Atomics.notify(header, 0);
};

// The SharedArrayBuffer layout: a 2-int (8-byte) header followed by the JSON payload bytes.
// Shared with the driver in sandbox.ts; kept here next to the writer that produces it.
const HEADER_BYTES = 8;
