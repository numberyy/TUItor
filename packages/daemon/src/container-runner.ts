import { RUNCODE_VERSION, type RunLanguage, type RunResult } from "@tuitor/schemas";
import { testSource } from "./turn-rules";

// Opt-in rootless Podman multi-language code runner for Python, C, and Rust.
// JS and TS always run in QuickJS WASM (Sandbox); container execution only runs when the learner
// opts in via `TUITOR_CODE_RUNNER=podman` or `--allow-exec`. Uses `--pull=never` and `--network=none`
// so running learner/model code never causes network egress (local-first invariant).
//
// Enforcement guarantees:
// 1. Every container carries a unique `--name`, Podman-native `--timeout=<sec>` + `--stop-timeout=1`,
//    AND a host-side safety deadline that kills the child and runs `podman rm -f -t 0 <name>` so
//    endless loops (even ignoring SIGTERM) always terminate on time and leak zero containers.
// 2. Async execution (`runContainerAsync`) uses `Bun.spawn` off the main event loop so a long run or
//    endless loop in one session never stalls other sessions on `tuitord`.
// 3. Infrastructure failures (disabled runner, missing podman, missing local image, Podman exit 125)
//    always return `infraError: true` so the daemon refuses the turn instead of grading a right
//    answer as "wrong".
// 4. Test harnesses evaluate all test expressions BEFORE flushing stdout and emitting a fresh-line
//    sentinel, so `print("hi", end="")`, `printf("debug")`, or redirected stdout never break parsing.

export type ContainerLanguage = "python" | "c" | "rust";

const DEFAULT_IMAGES: Record<ContainerLanguage, string> = {
  python: "python:3.12-slim",
  c: "gcc:14",
  rust: "rust:1-slim",
};

export const CONTAINER_TIMEOUT_MS = 10_000;
const HOST_GRACE_MS = 2_000;
const MAX_OUTPUT_CHARS = 65_536;
export const TEST_SENTINEL = "__TUITOR_TESTS__:";

export const DEFAULT_LANGUAGES: readonly RunLanguage[] = ["js", "ts"];
export const PODMAN_LANGUAGES: readonly RunLanguage[] = ["js", "ts", "python", "c", "rust"];

let containerSeq = 0;

export function isContainerLanguage(language: RunLanguage): language is ContainerLanguage {
  return language === "python" || language === "c" || language === "rust";
}

export function isPodmanEnabled(
  env: Record<string, string | undefined> = process.env,
  allowExec = false,
): boolean {
  return allowExec || env.TUITOR_CODE_RUNNER?.trim().toLowerCase() === "podman";
}

export function runnableLanguagesFor(
  env: Record<string, string | undefined> = process.env,
  allowExec = false,
): RunLanguage[] {
  return isPodmanEnabled(env, allowExec) ? [...PODMAN_LANGUAGES] : [...DEFAULT_LANGUAGES];
}

export function imageFor(
  language: ContainerLanguage,
  env: Record<string, string | undefined> = process.env,
): string {
  const perLang =
    language === "python"
      ? env.TUITOR_RUNNER_IMAGE_PYTHON
      : language === "c"
        ? env.TUITOR_RUNNER_IMAGE_C
        : env.TUITOR_RUNNER_IMAGE_RUST;
  return perLang?.trim() || env.TUITOR_RUNNER_IMAGE?.trim() || DEFAULT_IMAGES[language];
}

// Deterministic per-run sentinel derived from the injected seed so learner code cannot accidentally
// collide with it while keeping journal replay 100% deterministic.
export function sentinelFor(seed: number): string {
  const tag = (Math.abs(Math.trunc(seed)) >>> 0).toString(36);
  return `__TUITOR_TESTS_${tag}__:`;
}

function nextContainerName(): string {
  containerSeq += 1;
  return `tuitor-run-${process.pid}-${containerSeq}`;
}

function timeoutSeconds(timeoutMs: number): number {
  return Math.max(1, Math.ceil(timeoutMs / 1000));
}

// Strict rootless Podman isolation flags: no network, read-only rootfs, bounded /tmp, memory, CPU,
// pids, all capabilities dropped, no privilege escalation, hard container timeout, and never pulling
// images over the network.
export function podmanArgs(
  language: ContainerLanguage,
  image: string,
  seed: number,
  isTestRun: boolean,
  opts: { containerName?: string; timeoutMs?: number } = {},
): string[] {
  const command = containerCommand(language, isTestRun);
  const timeoutSec = timeoutSeconds(opts.timeoutMs ?? CONTAINER_TIMEOUT_MS);
  return [
    "run",
    "--rm",
    "-i",
    ...(opts.containerName ? ["--name", opts.containerName] : []),
    "--pull=never",
    "--network=none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,size=64m",
    "--memory=256m",
    "--cpus=1",
    "--pids-limit=64",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--timeout=${timeoutSec}`,
    "--stop-timeout=1",
    "-e",
    `TUITOR_SEED=${seed}`,
    image,
    ...command,
  ];
}

function containerCommand(language: ContainerLanguage, _isTestRun: boolean): string[] {
  switch (language) {
    case "python":
      return ["python3", "-I", "-u", "-"];
    case "c":
      return [
        "sh",
        "-c",
        "cat > /tmp/main.c && gcc -O0 -Wall -Wextra -o /tmp/main /tmp/main.c -lm && /tmp/main",
      ];
    case "rust":
      return [
        "sh",
        "-c",
        "cat > /tmp/main.rs && rustc --edition 2021 -o /tmp/main /tmp/main.rs && /tmp/main",
      ];
  }
}

// Build the source program that runs `code` against boolean `tests` for any RunLanguage.
// JS/TS uses QuickJS's `testSource`; Python/C/Rust evaluate every test first, flush stdout, then
// emit a fresh-line sentinel (`<sentinel><json>`) so learner print/printf output (even without a
// trailing newline) stays cleanly in `output` and cannot corrupt test verdicts.
export function testSourceFor(
  code: string,
  tests: string[],
  language: RunLanguage,
  sentinel = TEST_SENTINEL,
): string {
  if (language === "js" || language === "ts") return testSource(code, tests);
  if (language === "python") return pythonTestSource(code, tests, sentinel);
  if (language === "c") return cTestSource(code, tests, sentinel);
  return rustTestSource(code, tests, sentinel);
}

function pythonTestSource(code: string, tests: string[], sentinel: string): string {
  return [
    "import json, os, random, sys",
    "random.seed(int(os.environ.get('TUITOR_SEED', '0')))",
    `__src = ${JSON.stringify(code)}`,
    `__tests = ${JSON.stringify(tests)}`,
    `__sentinel = ${JSON.stringify(sentinel)}`,
    "__ns = {}",
    "exec(compile(__src, '<learner>', 'exec'), __ns)",
    "__p, __e = [], []",
    "for __t in __tests:",
    "    try:",
    "        __p.append(bool(eval(__t, __ns)))",
    "        __e.append(None)",
    "    except Exception as __ex:",
    "        __p.append(False)",
    "        __e.append(f'{type(__ex).__name__}: {__ex}')",
    "sys.stdout.flush()",
    "sys.__stdout__.write('\\n' + __sentinel + json.dumps({'p': __p, 'e': __e}, separators=(',', ':')) + '\\n')",
    "sys.__stdout__.flush()",
  ].join("\n");
}

function cTestSource(code: string, tests: string[], sentinel: string): string {
  // Evaluate EVERY test expression BEFORE emitting the sentinel so learner printf(...) calls never
  // land in the middle of the JSON array or share a line with the sentinel.
  const evals = tests.map((t, i) => `  __p[${i}] = (${t}) ? true : false;`);
  return [
    "#include <stdio.h>",
    "#include <stdbool.h>",
    "#include <stdlib.h>",
    "#include <string.h>",
    "#include <math.h>",
    code,
    "int main(void) {",
    `  bool __p[${Math.max(1, tests.length)}];`,
    ...evals,
    "  fflush(stdout);",
    `  printf("\\n${sentinel}{\\"p\\":[");`,
    `  for (int __i = 0; __i < ${tests.length}; __i++) {`,
    '    printf("%s%s", __i > 0 ? "," : "", __p[__i] ? "true" : "false");',
    "  }",
    '  printf("]}\\n");',
    "  fflush(stdout);",
    "  return 0;",
    "}",
  ].join("\n");
}

function rustTestSource(code: string, tests: string[], sentinel: string): string {
  const checks = tests.map(
    (t, i) => `  {
    let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (${t}) as bool));
    match r {
      Ok(v) => { __p.push(if v { "true" } else { "false" }); __e.push(String::from("null")); }
      Err(err) => {
        let msg = err.downcast_ref::<&str>().map(|s| s.to_string())
          .or_else(|| err.downcast_ref::<String>().cloned())
          .unwrap_or_else(|| String::from("panic"));
        let esc = msg.replace('\\\\', "\\\\\\\\").replace('"', "\\\\\\"").replace('\\n', " ");
        __p.push("false");
        __e.push(format!("\\"panic: {}\\"", esc));
      }
    }
    let _ = ${i};
  }`,
  );
  return [
    "#![allow(dead_code, unused_variables, unused_imports)]",
    "use std::io::Write as _;",
    code,
    "fn main() {",
    "  let mut __p: Vec<&str> = Vec::new();",
    "  let mut __e: Vec<String> = Vec::new();",
    ...checks,
    "  let _ = std::io::stdout().flush();",
    `  println!("\\n${sentinel}{{\\"p\\":[{}],\\"e\\":[{}]}}", __p.join(","), __e.join(","));`,
    "  let _ = std::io::stdout().flush();",
    "}",
  ].join("\n");
}

// Wrap a bare function stub for interactive ctrl-r in C/Rust so syntax/type errors show cleanly.
function runnableSource(code: string, language: ContainerLanguage, isTestRun: boolean): string {
  if (isTestRun || language === "python") return code;
  if (language === "c" && !/\bmain\s*\(/.test(code)) {
    return `#include <stdio.h>\n#include <stdbool.h>\n#include <stdlib.h>\n${code}\nint main(void) { return 0; }\n`;
  }
  if (language === "rust" && !/\bfn\s+main\s*\(/.test(code)) {
    return `#![allow(dead_code, unused_variables)]\n${code}\nfn main() {}\n`;
  }
  return code;
}

export type SpawnSyncResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  elapsedMs?: number;
  spawnError?: string;
};

export type ContainerSpawn = (cmd: string[], stdin: string, timeoutMs: number) => SpawnSyncResult;
export type ContainerSpawnAsync = (
  cmd: string[],
  stdin: string,
  timeoutMs: number,
  containerName?: string,
) => Promise<SpawnSyncResult>;

function forceRemoveContainerSync(containerName: string): void {
  try {
    Bun.spawnSync(["podman", "rm", "-f", "-t", "0", containerName], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3_000,
    });
  } catch {
    // Best-effort cleanup when Podman itself is missing or already removed the container.
  }
}

async function forceRemoveContainerAsync(containerName: string): Promise<void> {
  try {
    const rm = Bun.spawn(["podman", "rm", "-f", "-t", "0", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await Promise.race([rm.exited, new Promise((r) => setTimeout(r, 3_000))]);
  } catch {
    // Best-effort cleanup.
  }
}

async function readStreamCapped(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  abortSignal: AbortSignal,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  abortSignal.addEventListener("abort", onAbort, { once: true });
  try {
    while (!abortSignal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && total < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(take === value.byteLength ? value : value.subarray(0, take));
        total += take;
      }
    }
  } catch {
    // Stream closed or cancelled on timeout — keep whatever was read so far.
  } finally {
    abortSignal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const realSpawn: ContainerSpawn = (cmd, stdin, timeoutMs) => {
  const start = Date.now();
  try {
    const res = Bun.spawnSync(cmd, {
      stdin: Buffer.from(stdin, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs + HOST_GRACE_MS,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout.toString("utf8"),
      stderr: res.stderr.toString("utf8"),
      timedOut: res.signalCode === "SIGTERM" || res.signalCode === "SIGKILL",
      elapsedMs: Date.now() - start,
    };
  } catch (e) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      elapsedMs: Date.now() - start,
      spawnError: (e as Error).message,
    };
  }
};

export const realSpawnAsync: ContainerSpawnAsync = async (cmd, stdin, timeoutMs, containerName) => {
  const start = Date.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, {
      stdin: Buffer.from(stdin, "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      elapsedMs: Date.now() - start,
      spawnError: (e as Error).message,
    };
  }

  let timedOut = false;
  const ac = new AbortController();
  const maxReadBytes = MAX_OUTPUT_CHARS * 2;
  const stdoutP = readStreamCapped(
    proc.stdout as ReadableStream<Uint8Array> | null,
    maxReadBytes,
    ac.signal,
  );
  const stderrP = readStreamCapped(
    proc.stderr as ReadableStream<Uint8Array> | null,
    maxReadBytes,
    ac.signal,
  );

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    ac.abort();
    if (containerName) void forceRemoveContainerAsync(containerName);
  }, timeoutMs + HOST_GRACE_MS);

  const exitCode = await Promise.race([
    proc.exited,
    new Promise<null>((resolve) => {
      ac.signal.addEventListener("abort", () => resolve(null), { once: true });
    }),
  ]);
  clearTimeout(timer);

  if (timedOut && containerName) {
    await forceRemoveContainerAsync(containerName);
  }
  const [stdout, stderr] = await Promise.all([stdoutP, stderrP]);
  return {
    exitCode: timedOut ? null : exitCode,
    stdout,
    stderr,
    timedOut,
    elapsedMs: Date.now() - start,
  };
};

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_OUTPUT_CHARS), truncated: true };
}

function stripTrailingNewlines(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 10) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

// Split optional `<sentinel>` line from stdout so user output and test JSON stay separate.
// Works even when learner code prints without a trailing newline (`print("hi", end="")`), because
// the test harness flushes stdout and prepends a `\n` before `<sentinel>`.
export function extractSentinel(
  stdout: string,
  sentinel = TEST_SENTINEL,
): { output: string; value?: string } {
  const normalized = stdout.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    if (line.startsWith(sentinel)) {
      const value = line.slice(sentinel.length).trim();
      const rest = stripTrailingNewlines([...lines.slice(0, i), ...lines.slice(i + 1)].join("\n"));
      return { output: rest, value };
    }
  }
  // Fallback if sentinel somehow shared a line without a leading newline.
  const idx = normalized.lastIndexOf(sentinel);
  if (idx >= 0) {
    const after = normalized.slice(idx + sentinel.length);
    const nl = after.indexOf("\n");
    const value = (nl >= 0 ? after.slice(0, nl) : after).trim();
    const rest = stripTrailingNewlines(normalized.slice(0, idx) + (nl >= 0 ? after.slice(nl) : ""));
    return { output: rest, value };
  }
  return { output: stripTrailingNewlines(normalized) };
}

function isMissingImageError(stderr: string): boolean {
  return /image not known|no such image|unable to find image|short-name/i.test(stderr);
}

function isPodmanInfraFailure(exitCode: number | null, stderr: string): boolean {
  if (isMissingImageError(stderr)) return true;
  if (exitCode === 125 && /^Error:/m.test(stderr)) return true;
  if (
    (exitCode === 126 || exitCode === 127) &&
    /not found|no such file|executable file not found|permission denied/i.test(stderr)
  ) {
    return true;
  }
  return false;
}

function classifyContainerResult(
  res: SpawnSyncResult,
  language: ContainerLanguage,
  image: string,
  isTestRun: boolean,
  sentinel: string,
  timeoutMs: number,
): RunResult {
  const timeoutSec = timeoutSeconds(timeoutMs);
  if (res.spawnError !== undefined) {
    return {
      version: RUNCODE_VERSION,
      ok: false,
      output: "",
      error: `podman failed to start (${res.spawnError}); install rootless podman to run ${language} code`,
      infraError: true,
      truncated: false,
    };
  }
  const stderr = res.stderr.trim();
  // Podman's `--timeout=<sec>` stops the container cleanly at the limit and typically exits with
  // 255 (or 137/143 depending on Podman/conmon version). Require elapsedMs close to timeoutSec so
  // explicit `sys.exit(255)` in fast learner code is never misclassified as a timeout.
  const podmanTimedOut =
    res.timedOut === true ||
    ((res.exitCode === 255 || res.exitCode === 137 || res.exitCode === 143) &&
      (res.elapsedMs ?? 0) >= timeoutSec * 1000 - 300 &&
      !isPodmanInfraFailure(res.exitCode, stderr));
  if (podmanTimedOut) {
    return {
      version: RUNCODE_VERSION,
      ok: false,
      output: cap(res.stdout).text,
      error: `the code ran too long and was stopped (${timeoutSec}s container limit); look for an endless loop`,
      truncated: res.stdout.length > MAX_OUTPUT_CHARS,
    };
  }
  if (res.exitCode !== 0) {
    const missingImage = isMissingImageError(stderr);
    const infraError = isPodmanInfraFailure(res.exitCode, stderr);
    const errMsg = missingImage
      ? `container image "${image}" is not pulled locally — run: podman pull ${image} (or set TUITOR_RUNNER_IMAGE=<local-image>)`
      : stderr || `container exited with code ${res.exitCode ?? "unknown"}`;
    const cutOut = cap(stripTrailingNewlines(res.stdout));
    const cutErr = cap(errMsg);
    return {
      version: RUNCODE_VERSION,
      ok: false,
      output: cutOut.text,
      error: cutErr.text,
      ...(infraError ? { infraError: true } : {}),
      truncated: cutOut.truncated || cutErr.truncated,
    };
  }
  const extracted = isTestRun
    ? extractSentinel(res.stdout, sentinel)
    : { output: stripTrailingNewlines(res.stdout) };
  const cutOut = cap(extracted.output);
  return {
    version: RUNCODE_VERSION,
    ok: true,
    output: cutOut.text,
    ...(extracted.value !== undefined ? { value: extracted.value } : {}),
    truncated: cutOut.truncated,
  };
}

export type RunContainerArgs = {
  source: string;
  language: ContainerLanguage;
  seed: number;
  isTestRun?: boolean;
  sentinel?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  allowExec?: boolean;
  spawn?: ContainerSpawn;
  spawnAsync?: ContainerSpawnAsync;
};

function disabledResult(language: ContainerLanguage): RunResult {
  return {
    version: RUNCODE_VERSION,
    ok: false,
    output: "",
    error: `${language} code execution is disabled (pass --allow-exec or set TUITOR_CODE_RUNNER=podman)`,
    infraError: true,
    truncated: false,
  };
}

export function runContainer(args: RunContainerArgs): RunResult {
  const env = args.env ?? process.env;
  if (!isPodmanEnabled(env, args.allowExec)) return disabledResult(args.language);
  const timeoutMs = args.timeoutMs ?? CONTAINER_TIMEOUT_MS;
  const image = imageFor(args.language, env);
  const containerName = nextContainerName();
  const cmd = [
    "podman",
    ...podmanArgs(args.language, image, args.seed, args.isTestRun === true, {
      containerName,
      timeoutMs,
    }),
  ];
  const stdin = runnableSource(args.source, args.language, args.isTestRun === true);
  const spawn = args.spawn ?? realSpawn;
  const res = spawn(cmd, stdin, timeoutMs);
  if (res.timedOut && !args.spawn) forceRemoveContainerSync(containerName);
  return classifyContainerResult(
    res,
    args.language,
    image,
    args.isTestRun === true,
    args.sentinel ?? TEST_SENTINEL,
    timeoutMs,
  );
}

export async function runContainerAsync(args: RunContainerArgs): Promise<RunResult> {
  const env = args.env ?? process.env;
  if (!isPodmanEnabled(env, args.allowExec)) return disabledResult(args.language);
  const timeoutMs = args.timeoutMs ?? CONTAINER_TIMEOUT_MS;
  const image = imageFor(args.language, env);
  const containerName = nextContainerName();
  const cmd = [
    "podman",
    ...podmanArgs(args.language, image, args.seed, args.isTestRun === true, {
      containerName,
      timeoutMs,
    }),
  ];
  const stdin = runnableSource(args.source, args.language, args.isTestRun === true);
  const spawnAsync = args.spawnAsync ?? realSpawnAsync;
  const res = await spawnAsync(cmd, stdin, timeoutMs, containerName);
  return classifyContainerResult(
    res,
    args.language,
    image,
    args.isTestRun === true,
    args.sentinel ?? TEST_SENTINEL,
    timeoutMs,
  );
}

export type PodmanProbe = {
  enabled: boolean;
  ok: boolean;
  detail: string;
};

export function probePodman(
  env: Record<string, string | undefined> = process.env,
  spawn: ContainerSpawn = realSpawn,
): PodmanProbe {
  if (!isPodmanEnabled(env)) {
    return { enabled: false, ok: true, detail: "disabled (QuickJS WASM only for JS/TS)" };
  }
  const ver = spawn(["podman", "--version"], "", 3_000);
  if (ver.spawnError !== undefined || ver.exitCode !== 0) {
    return {
      enabled: true,
      ok: false,
      detail: `podman not available (${ver.spawnError ?? (ver.stderr.trim() || "not found")})`,
    };
  }
  const version = ver.stdout.trim() || "podman";
  const imgs = `python=${imageFor("python", env)}, c=${imageFor("c", env)}, rust=${imageFor("rust", env)}`;
  return { enabled: true, ok: true, detail: `${version} (pull=never, network=none; ${imgs})` };
}
