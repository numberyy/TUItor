import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

// Code-enforced local file & directory reader/searcher (Spec 20 PR 3).
// Security invariants enforced strictly in code (never delegated to LLM prompts):
// 1. Only paths/directories explicitly named by the user are readable (`FileScope`).
// 2. Every allowed root AND every target path is canonicalized with `realpathSync`, defeating
//    `../` traversal and symlink escapes outside the user-named folder.
// 3. Dotfiles/dotdirs, `.gitignore`d files, binaries, and secret/credential files are ALWAYS blocked.
// 4. Slices are read directly on demand from disk (ZERO SourceStore DB) and capped at 4,000 chars.

export const MAX_READ_CHARS = 4_000;
export const MAX_READ_LINES = 120;
export const MAX_SEARCH_MATCHES = 30;
export const MAX_SEARCH_CHARS = 4_000;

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

const SECRET_EXTS = new Set([
  "pem",
  "key",
  "p12",
  "pfx",
  "jks",
  "keystore",
  "kdbx",
  "der",
  "csr",
  "secret",
  "env",
]);

const SECRET_NAMES = new Set([
  "auth.json",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  "secrets.toml",
  "master.key",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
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
  md: "markdown",
  toml: "toml",
  yaml: "yaml",
  yml: "yaml",
  pdf: "pdf",
};

export function languageForFile(path: string): string {
  const base = basename(path).toLowerCase();
  if (base === "makefile" || base === "dockerfile") return "bash";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "text";
  const ext = base.slice(dot + 1);
  return EXT_LANG[ext] ?? (ext || "text");
}

function extOf(path: string): string {
  const base = basename(path).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

// Block dotfiles/dotdirs, private keys, and credential files anywhere in a relative path or basename.
export function isSecretPath(relOrName: string): boolean {
  const parts = relOrName.split(/[\\/]/).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith(".")) return true;
  }
  const base = (parts.at(-1) ?? "").toLowerCase();
  if (SECRET_NAMES.has(base)) return true;
  if (
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    base.startsWith("id_ecdsa") ||
    base.startsWith("id_dsa")
  ) {
    return true;
  }
  if (SECRET_EXTS.has(extOf(base))) return true;
  if (/(^|[._-])(secret|secrets|credential|credentials|private[_-]?key)([._-]|$)/.test(base)) {
    return true;
  }
  return false;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sample = Math.min(buf.length, 8192);
  for (let i = 0; i < sample; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export type FileScope = {
  // Canonical real paths of explicitly allowed single files.
  readonly files: readonly string[];
  // Canonical real paths of explicitly allowed directories.
  readonly dirs: readonly string[];
  // Working directory for resolving relative user paths.
  readonly cwd: string;
};

// Build a canonicalized, code-enforced FileScope from paths explicitly named by the user.
export function createFileScope(allowedPaths: readonly string[], cwd = process.cwd()): FileScope {
  const files: string[] = [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const raw of allowedPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = resolve(cwd, trimmed);
    if (!existsSync(abs)) continue;
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(real);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      seen.add(real);
      dirs.push(real);
    } else if (st.isFile()) {
      if (isSecretPath(basename(real)) || isSecretPath(basename(abs))) continue;
      seen.add(real);
      files.push(real);
    }
  }
  return { files, dirs, cwd };
}

const PATH_TRAIL_PUNCT = new Set([")", ",", ".", ";", ":", "!", "?", "'", '"', "`"]);

function trimTrailingPathPunct(raw: string): string {
  let end = raw.length;
  while (end > 0 && PATH_TRAIL_PUNCT.has(raw[end - 1] ?? "")) end -= 1;
  return raw.slice(0, end);
}

// Extract existing local file or directory paths explicitly mentioned verbatim by the user.
// Ignores URLs and tokens without path separators or file extensions.
export function extractUserPaths(texts: readonly string[], cwd = process.cwd()): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    // Strip URLs first so URL paths are never mistaken for local file paths.
    const withoutUrls = text.replace(/https?:\/\/\S+/gi, " ");
    const tokens =
      withoutUrls.match(/(?:~\/|\/|\.\.?\/|[A-Za-z0-9._-]+\/)[A-Za-z0-9._/+-]+/g) ?? [];
    for (const raw of tokens) {
      const cleaned = trimTrailingPathPunct(raw);
      if (!cleaned || cleaned === "/" || cleaned === "." || cleaned === "..") continue;
      const expanded =
        cleaned.startsWith("~/") && process.env.HOME
          ? join(process.env.HOME, cleaned.slice(2))
          : cleaned;
      const abs = resolve(cwd, expanded);
      if (seen.has(abs) || !existsSync(abs)) continue;
      try {
        const real = realpathSync(abs);
        const st = statSync(real);
        if (st.isFile() && isSecretPath(basename(real))) continue;
        seen.add(abs);
        found.push(real);
      } catch {
        // Ignore unreadable paths.
      }
    }
  }
  return found;
}

function isGitIgnored(absFile: string, rootDir: string): boolean {
  const res = Bun.spawnSync(["git", "check-ignore", "-q", "--", absFile], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  return res.exitCode === 0;
}

// Resolve and authorize a target file strictly inside `scope` via `realpathSync`.
export function authorizeFile(
  target: string,
  scope: FileScope,
): { ok: true; realPath: string; displayPath: string } | { ok: false; error: string } {
  const trimmed = target.trim();
  if (!trimmed) return { ok: false, error: "file path cannot be empty" };

  // Check candidate resolutions: exact absolute, relative to each allowed dir, relative to cwd,
  // or matching an allowed file by basename/suffix.
  const candidates: string[] = [];
  if (isAbsolute(trimmed)) {
    candidates.push(trimmed);
  } else {
    for (const dir of scope.dirs) candidates.push(resolve(dir, trimmed));
    candidates.push(resolve(scope.cwd, trimmed));
    for (const f of scope.files) {
      if (f === trimmed || basename(f) === trimmed || f.endsWith(`${sep}${trimmed}`)) {
        candidates.push(f);
      }
    }
  }

  let matchedReal: string | undefined;
  let matchedCandidate: string | undefined;
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      const real = realpathSync(cand);
      if (statSync(real).isFile()) {
        matchedReal = real;
        matchedCandidate = cand;
        break;
      }
    } catch {
      // Keep searching.
    }
  }

  if (!matchedReal || !matchedCandidate) {
    return { ok: false, error: `file not found or not accessible: "${target}"` };
  }

  // Strictly enforce allowlist AFTER canonical realpathSync resolution (defeats symlink escapes!).
  const allowedFile = scope.files.includes(matchedReal);
  const containingDir = scope.dirs.find(
    (dir) => matchedReal === dir || matchedReal.startsWith(`${dir}${sep}`),
  );
  if (!allowedFile && !containingDir) {
    return {
      ok: false,
      error: `access refused: "${target}" resolves outside the user-named files/directories`,
    };
  }

  // Strictly block dotfiles and secret/credential files even inside an allowed directory.
  const relFromRoot = containingDir ? relative(containingDir, matchedReal) : basename(matchedReal);
  if (isSecretPath(relFromRoot) || isSecretPath(basename(matchedReal))) {
    return {
      ok: false,
      error: `access refused: "${basename(matchedReal)}" is a blocked dotfile or secret/key file`,
    };
  }

  // Respect `.gitignore` inside git worktrees for directory-scoped reads.
  if (containingDir && !allowedFile && isGitIgnored(matchedReal, containingDir)) {
    return {
      ok: false,
      error: `access refused: "${relFromRoot}" is ignored by .gitignore`,
    };
  }

  const displayPath = containingDir
    ? relative(containingDir, matchedReal).split(sep).join("/")
    : relative(scope.cwd, matchedReal).startsWith("..")
      ? basename(matchedReal)
      : relative(scope.cwd, matchedReal).split(sep).join("/");

  return { ok: true, realPath: matchedReal, displayPath };
}

export type ReadFileParams = {
  path: string;
  startLine?: number;
  endLine?: number;
  startPage?: number;
  endPage?: number;
};

export type ReadFileResult =
  | {
      ok: true;
      path: string;
      language: string;
      totalLines: number;
      startLine: number;
      endLine: number;
      truncated: boolean;
      content: string;
    }
  | { ok: false; error: string };

function readPdfSlice(
  realPath: string,
  displayPath: string,
  startPage = 1,
  endPage = startPage + 2,
): ReadFileResult {
  const from = Math.max(1, Math.floor(startPage));
  const to = Math.max(from, Math.min(from + 4, Math.floor(endPage)));
  const proc = Bun.spawnSync(["pdftotext", "-f", String(from), "-l", String(to), realPath, "-"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    return {
      ok: false,
      error: `cannot extract text from PDF "${displayPath}" (install poppler/pdftotext locally, or paste the relevant excerpt directly)`,
    };
  }
  const raw = new TextDecoder().decode(proc.stdout).replace(/\r\n/g, "\n").trim();
  if (!raw) {
    return {
      ok: false,
      error: `PDF pages ${from}-${to} of "${displayPath}" contained no extractable text (possibly scanned images)`,
    };
  }
  const truncated = raw.length > MAX_READ_CHARS;
  const content = truncated ? `${raw.slice(0, MAX_READ_CHARS)}\n… [truncated]` : raw;
  const lines = content.split("\n").length;
  return {
    ok: true,
    path: displayPath,
    language: "pdf",
    totalLines: lines,
    startLine: from,
    endLine: to,
    truncated,
    content,
  };
}

// Read a bounded, line-numbered excerpt directly from an authorized file on disk.
export function readFileSlice(params: ReadFileParams, scope: FileScope): ReadFileResult {
  const auth = authorizeFile(params.path, scope);
  if (!auth.ok) return auth;

  const lang = languageForFile(auth.realPath);
  if (lang === "pdf") {
    return readPdfSlice(auth.realPath, auth.displayPath, params.startPage, params.endPage);
  }

  let buf: Buffer;
  try {
    buf = readFileSync(auth.realPath);
  } catch (e) {
    return { ok: false, error: `failed to read "${auth.displayPath}": ${(e as Error).message}` };
  }
  if (isBinaryBuffer(buf)) {
    return { ok: false, error: `"${auth.displayPath}" is a binary file` };
  }

  const allLines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const totalLines = allLines.length;
  const start = Math.max(1, Math.min(totalLines, Math.floor(params.startLine ?? 1)));
  const reqEnd =
    params.endLine !== undefined
      ? Math.max(start, Math.floor(params.endLine))
      : start + MAX_READ_LINES - 1;
  const end = Math.min(totalLines, start + MAX_READ_LINES - 1, reqEnd);

  const numbered: string[] = [];
  let chars = 0;
  let actualEnd = start - 1;
  let truncated = end < totalLines && reqEnd >= totalLines;
  if (params.endLine !== undefined && reqEnd > start + MAX_READ_LINES - 1) truncated = true;

  for (let ln = start; ln <= end; ln++) {
    const line = `${ln}| ${allLines[ln - 1] ?? ""}`;
    if (chars + line.length + 1 > MAX_READ_CHARS) {
      truncated = true;
      break;
    }
    numbered.push(line);
    chars += line.length + 1;
    actualEnd = ln;
  }

  return {
    ok: true,
    path: auth.displayPath,
    language: lang,
    totalLines,
    startLine: start,
    endLine: Math.max(start, actualEnd),
    truncated,
    content: numbered.join("\n"),
  };
}

export type SearchFilesParams = {
  query: string;
  dir?: string;
  glob?: string;
  maxMatches?: number;
};

export type SearchFilesResult =
  | {
      ok: true;
      matches: { path: string; line: number; text: string }[];
      truncated: boolean;
      filesSearched: number;
    }
  | { ok: false; error: string };

function walkSafeFiles(rootDir: string): string[] {
  // Inside a git repo, let git handle `.gitignore` filtering cleanly.
  const inside = Bun.spawnSync(["git", "rev-parse", "--is-inside-work-tree"], {
    cwd: rootDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const out: string[] = [];
  if (inside.exitCode === 0 && inside.stdout.toString("utf8").trim() === "true") {
    const listed = Bun.spawnSync(
      ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."],
      { cwd: rootDir, stdout: "pipe", stderr: "pipe" },
    );
    if (listed.exitCode === 0) {
      for (const rel of listed.stdout.toString("utf8").split("\0")) {
        if (!rel || isSecretPath(rel)) continue;
        if (rel.split("/").some((s) => SKIP_DIRS.has(s))) continue;
        const full = resolve(rootDir, rel);
        try {
          const real = realpathSync(full);
          if (!real.startsWith(`${rootDir}${sep}`)) continue;
          if (statSync(real).isFile() && !isSecretPath(basename(real))) out.push(real);
        } catch {
          // Skip broken/deleted entries.
        }
      }
      return out;
    }
  }

  const walk = (cur: string): void => {
    let entries: Dirent<string>[];
    try {
      entries = readdirSync(cur, { withFileTypes: true, encoding: "utf8" });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = join(cur, entry.name);
      let real: string;
      try {
        real = realpathSync(full);
      } catch {
        continue;
      }
      if (!real.startsWith(`${rootDir}${sep}`)) continue; // Defeat symlink escapes!
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(real);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, real);
        if (!isSecretPath(rel) && !isSecretPath(basename(real))) out.push(real);
      }
    }
  };
  walk(rootDir);
  return out;
}

function globMatches(relPath: string, glob?: string): boolean {
  if (!glob || glob.trim().length === 0) return true;
  const g = glob.trim().replace(/^\*\*\//, "");
  if (g.startsWith("*.")) return relPath.toLowerCase().endsWith(g.slice(1).toLowerCase());
  return relPath.toLowerCase().includes(g.toLowerCase());
}

// Search text across authorized user-named files/directories only (no symlink escape, no secrets).
export function searchFilesInScope(params: SearchFilesParams, scope: FileScope): SearchFilesResult {
  const needle = params.query.trim();
  if (!needle) return { ok: false, error: "search query cannot be empty" };
  if (scope.dirs.length === 0 && scope.files.length === 0) {
    return {
      ok: false,
      error: "no user-named local files or directories are in scope for this session",
    };
  }

  let searchDirs = [...scope.dirs];
  if (params.dir) {
    const abs = resolve(scope.cwd, params.dir);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      return { ok: false, error: `directory not found: "${params.dir}"` };
    }
    const allowed = scope.dirs.some((d) => real === d || real.startsWith(`${d}${sep}`));
    if (!allowed) {
      return {
        ok: false,
        error: `access refused: "${params.dir}" resolves outside the user-named directories`,
      };
    }
    searchDirs = [real];
  }

  const candidateFiles = new Map<string, string>(); // realPath -> displayPath
  for (const dir of searchDirs) {
    for (const f of walkSafeFiles(dir)) {
      const disp = relative(dir, f).split(sep).join("/");
      if (globMatches(disp, params.glob)) candidateFiles.set(f, disp);
    }
  }
  if (!params.dir) {
    for (const f of scope.files) {
      const disp = relative(scope.cwd, f).startsWith("..")
        ? basename(f)
        : relative(scope.cwd, f).split(sep).join("/");
      if (globMatches(disp, params.glob)) candidateFiles.set(f, disp);
    }
  }

  const limit = Math.min(MAX_SEARCH_MATCHES, Math.max(1, params.maxMatches ?? MAX_SEARCH_MATCHES));
  const lowerNeedle = needle.toLowerCase();
  const matches: { path: string; line: number; text: string }[] = [];
  let chars = 0;
  let truncated = false;
  let filesSearched = 0;

  for (const [real, disp] of candidateFiles) {
    if (matches.length >= limit || chars >= MAX_SEARCH_CHARS) {
      truncated = true;
      break;
    }
    let buf: Buffer;
    try {
      const st = statSync(real);
      if (st.size > 1_000_000) continue;
      buf = readFileSync(real);
    } catch {
      continue;
    }
    if (isBinaryBuffer(buf)) continue;
    filesSearched += 1;
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!line.toLowerCase().includes(lowerNeedle)) continue;
      const snippet = line.length > 200 ? `${line.slice(0, 200)}…` : line;
      chars += disp.length + snippet.length + 12;
      if (matches.length >= limit || chars > MAX_SEARCH_CHARS) {
        truncated = true;
        break;
      }
      matches.push({ path: disp, line: i + 1, text: snippet });
    }
  }

  return { ok: true, matches, truncated, filesSearched };
}
