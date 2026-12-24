import { z } from "zod";

// run_code result schema v1. The daemon brokers code execution in a QuickJS sandbox inside a
// Worker (the real WASM boundary). A run never throws out of Dispatch — a guest error, a
// resource-limit hit, or a Worker crash all land as a structured RunResult, never a daemon crash.
//
// `output` is the captured console.log stream (the guest's stdout-equivalent). `value` is the final
// expression value as console.log shows it, absent when the program produced none or errored. `error`
// is the guest's thrown error message (a guest fault is data, not a Dispatch error). `truncated` flags
// that one of these texts was cut to the cap.

export const RUNCODE_VERSION = 1;

export const RunLanguage = z.enum(["js", "ts", "python", "c", "rust"]);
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
  // True when execution failed due to runner/environment infrastructure (disabled runner, missing
  // podman or local image, container runtime error) rather than a fault in learner code. Callers
  // must refuse the submission instead of grading a right answer as "wrong".
  infraError: z.boolean().optional(),
  truncated: z.boolean(),
});
export type RunResult = z.infer<typeof RunResult>;
