import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { TrackSource } from "@tuitor/schemas";

// Local source loader for code-grounded courses (`tuitor learn --file / --dir / --diff`).
// Purely local and zero-dependency so CLI startup stays fast.

export const MAX_SOURCE_FILES = 20;
export const MAX_SOURCE_BYTES = 56_000;

const SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  "coverage",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".cache",
]);

const SKIP_FILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  ".DS_Store",
]);

const EXT_LANG: Record<string, string> = {
  py: "python",
  pyi: "python",
  triton: "python",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cu: "cuda",
  cuh: "cuda",
  rs: "rust",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "js",
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "ts",
  go: "go",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  json: "json",
  diff: "diff",
  patch: "diff",
  md: "markdown",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
};

export function languageForPath(path: string): string {
  const base = basename(path).toLowerCase();
  if (base === "makefile" || base === "dockerfile") return "bash";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "text";
  const ext = base.slice(dot + 1);
  return EXT_LANG[ext] ?? (ext || "text");
}

function isBinary(buf: Buffer): boolean {
  const sample = Math.min(buf.length, 8192);
  for (let i = 0; i < sample; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function displayPath(abs: string, cwd: string, used: Set<string>): string {
  const rel = relative(cwd, abs);
  let candidate =
    rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.split(sep).join("/") : basename(abs);
  if (candidate.length > 260) candidate = basename(abs);
  if (!used.has(candidate)) {
    used.add(candidate);
    return candidate;
  }
  let n = 2;
  while (used.has(`${candidate}#${n}`)) n++;
  const unique = `${candidate}#${n}`;
  used.add(unique);
  return unique;
}

function truncateToBudget(content: string, maxChars: number): { text: string; truncated: boolean } {
  const normalized = content.replace(/\r\n/g, "\n");
  if (normalized.length <= maxChars) return { text: normalized, truncated: false };
  const lines = normalized.split("\n");
  const kept: string[] = [];
  let len = 0;
  for (const line of lines) {
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (len + add > maxChars) break;
    kept.push(line);
    len += add;
  }
  if (kept.length === 0) return { text: normalized.slice(0, maxChars), truncated: true };
  return { text: kept.join("\n"), truncated: true };
}

function walkDir(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".env.example") {
      if (entry.isDirectory() || SKIP_FILES.has(entry.name)) continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkDir(full, out);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      out.push(full);
    }
  }
}

export type SourceOptions = {
  files?: string[];
  dir?: string;
  diff?: string | true;
};

export type LoadedSources = {
  sources: TrackSource[];
  derivedTopic: string;
  notice: string;
  skipped: string[];
  truncated: boolean;
};

// Load local files, a directory tree, and/or a git diff into bounded TrackSources.
export function loadSources(opts: SourceOptions, cwd = process.cwd()): LoadedSources {
  const sources: TrackSource[] = [];
  const skipped: string[] = [];
  const usedPaths = new Set<string>();
  let totalChars = 0;
  let truncated = false;

  const pushFile = (abs: string, strict: boolean): void => {
    if (!existsSync(abs)) {
      throw new Error(`source file not found: ${abs}`);
    }
    const st = statSync(abs);
    if (st.isDirectory()) {
      throw new Error(`"${abs}" is a directory — use --dir instead of --file`);
    }
    const buf = readFileSync(abs);
    if (buf.length === 0) {
      if (strict) throw new Error(`source file is empty: ${abs}`);
      return;
    }
    if (isBinary(buf)) {
      if (strict) throw new Error(`"${abs}" looks like a binary file`);
      skipped.push(basename(abs));
      return;
    }
    if (sources.length >= MAX_SOURCE_FILES) {
      skipped.push(relative(cwd, abs) || basename(abs));
      return;
    }
    const remaining = MAX_SOURCE_BYTES - totalChars;
    if (remaining < 200) {
      skipped.push(relative(cwd, abs) || basename(abs));
      return;
    }
    const raw = buf.toString("utf8");
    const cut = truncateToBudget(raw, remaining);
    if (cut.truncated) truncated = true;
    if (cut.text.trim().length === 0) return;
    const path = displayPath(abs, cwd, usedPaths);
    sources.push({ path, language: languageForPath(abs), content: cut.text });
    totalChars += cut.text.length;
  };

  for (const file of opts.files ?? []) {
    pushFile(resolve(cwd, file), true);
  }

  if (opts.dir !== undefined) {
    const absDir = resolve(cwd, opts.dir);
    if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
      throw new Error(`source directory not found: ${opts.dir}`);
    }
    const files: string[] = [];
    walkDir(absDir, files);
    if (files.length === 0) {
      throw new Error(`no readable source files found under "${opts.dir}"`);
    }
    for (const f of files) pushFile(f, false);
  }

  if (opts.diff !== undefined) {
    const rev = typeof opts.diff === "string" ? opts.diff : undefined;
    const diff = readGitDiff(rev, cwd);
    const remaining = MAX_SOURCE_BYTES - totalChars;
    if (remaining < 200 || sources.length >= MAX_SOURCE_FILES) {
      skipped.push("git-diff.diff");
    } else {
      const cut = truncateToBudget(diff, remaining);
      if (cut.truncated) truncated = true;
      const name = rev ? `git-diff-${rev.replace(/[^a-zA-Z0-9._-]+/g, "_")}.diff` : "git-diff.diff";
      const path = usedPaths.has(name) ? `git-diff-${sources.length + 1}.diff` : name;
      usedPaths.add(path);
      sources.push({ path, language: "diff", content: cut.text });
      totalChars += cut.text.length;
    }
  }

  if (sources.length === 0) {
    throw new Error("no readable source files were loaded");
  }

  const derivedTopic = deriveSourceTopic(sources, opts);
  const kb = (totalChars / 1024).toFixed(1);
  const names =
    sources.length <= 3
      ? sources.map((s) => s.path).join(", ")
      : `${sources
          .slice(0, 2)
          .map((s) => s.path)
          .join(", ")} + ${sources.length - 2} more`;
  const extra: string[] = [];
  if (truncated) extra.push("truncated to budget");
  if (skipped.length > 0) extra.push(`${skipped.length} skipped`);
  const suffix = extra.length > 0 ? ` — ${extra.join(", ")}` : "";
  const notice = `grounded in ${sources.length} ${sources.length === 1 ? "source" : "sources"} (${names}; ${kb} KB${suffix})`;
  return { sources, derivedTopic, notice, skipped, truncated };
}

function readGitDiff(rev: string | undefined, cwd: string): string {
  const run = (args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (rev !== undefined) {
    const res = run(["diff", rev]);
    if (res.exitCode !== 0) {
      const err = res.stderr.toString("utf8").trim() || "git diff failed";
      throw new Error(`git diff ${rev} failed: ${err}`);
    }
    const text = res.stdout.toString("utf8").trim();
    if (!text) throw new Error(`git diff ${rev} is empty`);
    return text;
  }
  const head = run(["diff", "HEAD"]);
  if (head.exitCode === 0 && head.stdout.toString("utf8").trim().length > 0) {
    return head.stdout.toString("utf8").trim();
  }
  const work = run(["diff"]);
  if (work.exitCode === 0 && work.stdout.toString("utf8").trim().length > 0) {
    return work.stdout.toString("utf8").trim();
  }
  const lastCommit = run(["diff", "HEAD~1..HEAD"]);
  if (lastCommit.exitCode === 0 && lastCommit.stdout.toString("utf8").trim().length > 0) {
    return lastCommit.stdout.toString("utf8").trim();
  }
  const err = head.stderr.toString("utf8").trim();
  if (err && head.exitCode !== 0) throw new Error(`git diff failed: ${err}`);
  throw new Error("git diff is empty (no uncommitted changes and no previous commit diff)");
}

// Check whether a bare positional arg after `--diff` looks like a git revision (so `tuitor learn --diff HEAD~1`
// treats HEAD~1 as the revision, whereas `tuitor learn --diff "Auth refactor"` treats it as the topic).
export function looksLikeGitRev(arg: string, cwd = process.cwd()): boolean {
  if (!arg || /\s/.test(arg)) return false;
  if (arg.includes("..")) {
    const [a, b] = arg.split("..");
    const left = a ? gitRevExists(a, cwd) : true;
    const right = b ? gitRevExists(b, cwd) : true;
    return left && right;
  }
  return (
    /^(HEAD|FETCH_HEAD|ORIG_HEAD|[0-9a-f]{7,40})([~^][0-9]*)*$/i.test(arg) && gitRevExists(arg, cwd)
  );
}

function gitRevExists(rev: string, cwd: string): boolean {
  const res = Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return res.exitCode === 0;
}

function stemTitle(path: string): string {
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.replace(/[_-]+/g, " ").trim() || base;
}

export function deriveSourceTopic(sources: TrackSource[], opts: SourceOptions): string {
  if (opts.dir !== undefined) {
    const dirName = basename(resolve(opts.dir)).replace(/[_-]+/g, " ").trim();
    return dirName || "Codebase";
  }
  if (opts.diff !== undefined && (opts.files?.length ?? 0) === 0) {
    return typeof opts.diff === "string" ? `Git diff ${opts.diff}` : "Git diff";
  }
  if (sources.length === 1) return stemTitle(sources[0]?.path ?? "Code");
  if (sources.length === 2) {
    return `${stemTitle(sources[0]?.path ?? "a")} and ${stemTitle(sources[1]?.path ?? "b")}`;
  }
  return `${stemTitle(sources[0]?.path ?? "code")} and ${sources.length - 1} more files`;
}
