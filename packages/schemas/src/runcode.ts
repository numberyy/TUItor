import { z } from "zod";
import { Provenance } from "./common";

// run_code result schema v1 (v0.2; roadmap 02; plans/08 execution-checked grading). The
// daemon brokers code execution in a QuickJS sandbox inside a Worker (the real WASM
// boundary; ADR-0020 placement decision). A run never throws out of Dispatch — a guest
// error, a resource-limit hit, or a Worker crash all land as a structured RunResult so the
// degradation ladder ends on text, never a daemon crash.
//
// `output` is the captured console.log stream (the guest's stdout-equivalent). `value` is
// the JSON-ish string form of the final expression value, absent when the program produced
// none or errored. `error` is the guest's thrown error message (a guest fault is data, not a
// Dispatch error). `truncated` flags that the output byte cap clipped the stream. `provenance`
// carries the run's birth session: run output is a text-bearing record (ADR-0020), so a
// tainted session's run is marked, and reading it back out propagates taint.

export const RUNCODE_VERSION = 1;

export const RunLanguage = z.enum(["js", "ts"]);
export type RunLanguage = z.infer<typeof RunLanguage>;

export const RunRequest = z.object({
  source: z.string(),
  language: RunLanguage,
});
export type RunRequest = z.infer<typeof RunRequest>;

export const RunResult = z.object({
  version: z.literal(RUNCODE_VERSION),
  ok: z.boolean(),
  output: z.string(),
  value: z.string().optional(),
  error: z.string().optional(),
  truncated: z.boolean(),
  provenance: Provenance,
});
export type RunResult = z.infer<typeof RunResult>;
