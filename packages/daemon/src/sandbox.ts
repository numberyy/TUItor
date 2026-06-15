import type { Provenance, RunResult } from "@tuitor/schemas";
import { RUNCODE_VERSION } from "@tuitor/schemas";

// The run_code sandbox driver (v0.2; ADR-0020 placement). Brokers code execution for Dispatch:
// the daemon stays one synchronous seam, so this driver blocks synchronously on a long-lived
// Worker (the real WASM boundary in sandbox-worker.ts) via a SharedArrayBuffer + Atomics.wait.
// TS is transpiled to JS here (Bun.Transpiler) BEFORE it ever enters the guest — the sandbox
// only ever evaluates plain JS.
//
// A run NEVER throws out of here: a guest error, a resource-limit hit, a transpile failure, or a
// Worker crash (the Atomics.wait times out) all return a structured RunResult so the degradation
// ladder lands on text, never a daemon crash (CONTEXT: degradation always lands somewhere useful).

// The shared buffer carries a 2-int (8-byte) header then the JSON result bytes. 256 KiB is
// comfortably above the 64 KiB output cap plus envelope. One comment: sized to hold a fully
// capped run output plus its JSON wrapper with headroom, never resized per call.
const SAB_BYTES = 256 * 1024;
const HEADER_BYTES = 8;
// Wall-clock ceiling the driver waits for a worker reply before declaring a crash. This is the
// backstop for a worker that died (segfault/OOM past the JS heap) and will never reply; the
// in-guest cycle/memory limits cut a runaway off long before this. Generous so a cold first run
// (WASM module load) is never mistaken for a crash.
const WORKER_TIMEOUT_MS = 10_000;

type WorkerOutcome = {
  ok: boolean;
  output: string;
  value?: string;
  error?: string;
  truncated: boolean;
};

// Bun's built-in transpiler — no dependency, deterministic. Reused across runs.
const tsTranspiler = new Bun.Transpiler({ loader: "ts" });

export class Sandbox {
  private worker: Worker | undefined;

  // The wall-clock ceiling for a worker reply (default WORKER_TIMEOUT_MS). Injectable so a test under
  // heavy full-suite CPU contention can widen it: the in-guest cycle/memory limits still win the race
  // and report the structured outcome ("interrupted" / "out of memory"), they just need wall-clock
  // slack to do so before this crash backstop fires. Production constructs it with the default.
  constructor(private readonly workerTimeoutMs: number = WORKER_TIMEOUT_MS) {}

  // Lazily spawn the worker on first run; reused for the session's lifetime. The worker owns
  // the QuickJS WASM module (loaded once), so the spawn cost is paid once.
  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./sandbox-worker.ts", import.meta.url).href);
    }
    return this.worker;
  }

  // Run `source` in the guest and return a structured RunResult. `language` selects the TS
  // transpile path; `seed` (from DispatchContext) seeds the guest's deterministic Date/random so
  // the same source replays byte-identically. `provenance` stamps the run as a text-bearing record
  // (ADR-0020). Never throws.
  run(args: {
    source: string;
    language: "js" | "ts";
    seed: number;
    provenance: Provenance;
  }): RunResult {
    const { language, seed, provenance } = args;
    let js: string;
    if (language === "ts") {
      try {
        js = tsTranspiler.transformSync(args.source);
      } catch (e) {
        // A transpile failure is a guest-content fault, not a daemon error: it lands as a failed
        // RunResult so the ladder stays on text.
        return this.fail(`transpile error: ${(e as Error).message}`, provenance);
      }
    } else {
      js = args.source;
    }

    const sab = new SharedArrayBuffer(SAB_BYTES);
    const header = new Int32Array(sab, 0, 2);
    const worker = this.ensureWorker();
    worker.postMessage({ sab, source: js, seed });

    // Block synchronously until the worker stores the ready flag or the timeout elapses. A
    // timed-out wait means the worker never replied — a crash — so the run fails structurally.
    const waited = Atomics.wait(header, 0, 0, this.workerTimeoutMs);
    if (waited === "timed-out") {
      // The worker is in an unknown state (it may have crashed mid-run); drop it so the next run
      // spawns a fresh one rather than racing a possibly-dead worker.
      this.dropWorker();
      return this.fail("worker did not respond (possible crash); run did not complete", provenance);
    }
    const len = Atomics.load(header, 1);
    const bytes = new Uint8Array(sab, HEADER_BYTES, len);
    const outcome = JSON.parse(new TextDecoder().decode(bytes)) as WorkerOutcome;
    return {
      version: RUNCODE_VERSION,
      ok: outcome.ok,
      output: outcome.output,
      value: outcome.value,
      error: outcome.error,
      truncated: outcome.truncated,
      provenance,
    };
  }

  private fail(error: string, provenance: Provenance): RunResult {
    return {
      version: RUNCODE_VERSION,
      ok: false,
      output: "",
      error,
      truncated: false,
      provenance,
    };
  }

  private dropWorker(): void {
    this.worker?.terminate();
    this.worker = undefined;
  }

  // Tear down the worker (daemon shutdown). Idempotent.
  dispose(): void {
    this.dropWorker();
  }
}
