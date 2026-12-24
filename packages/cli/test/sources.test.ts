import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isSecretFile, languageForPath, loadSources, looksLikeGitRev } from "../src/sources";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tuitor-sources-"));
  dirs.push(d);
  return d;
}

function gitIn(root: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString("utf8"));
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("loadSources — --file, --dir, and --diff", () => {
  test("loads single and multiple files, blocks secret/key files, binaries, and directories", () => {
    const root = tempDir();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "attn.py"), "def sdpa(q, k, v):\n    return q @ k.T\n");
    writeFileSync(join(root, "src", "kernel.cu"), "__global__ void k() {}\n");
    writeFileSync(join(root, ".env"), "API_KEY=supersecret\n");
    writeFileSync(join(root, "deploy.pem"), "-----BEGIN PRIVATE KEY-----\n");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));

    const one = loadSources({ files: ["src/attn.py"] }, root);
    expect(one.sources).toEqual([
      {
        path: "src/attn.py",
        language: "python",
        content: "def sdpa(q, k, v):\n    return q @ k.T\n",
      },
    ]);
    expect(one.derivedTopic).toBe("attn");
    expect(one.notice).toContain("grounded in 1 source (src/attn.py;");
    expect(one.notice).toContain("tok/turn");

    const two = loadSources({ files: ["src/attn.py", "src/kernel.cu"] }, root);
    expect(two.sources.map((s) => [s.path, s.language])).toEqual([
      ["src/attn.py", "python"],
      ["src/kernel.cu", "cuda"],
    ]);
    expect(two.derivedTopic).toBe("attn and kernel");

    expect(() => loadSources({ files: [".env"] }, root)).toThrow("secret or key file");
    expect(() => loadSources({ files: ["deploy.pem"] }, root)).toThrow("secret or key file");
    expect(() => loadSources({ files: ["bin.dat"] }, root)).toThrow("binary");
    expect(() => loadSources({ files: ["src"] }, root)).toThrow("use --dir");
    expect(() => loadSources({ files: ["missing.py"] }, root)).toThrow("not found");
    expect(isSecretFile(".npmrc")).toBe(true);
    expect(isSecretFile("auth.json")).toBe(true);
    expect(isSecretFile("src/attention.py")).toBe(false);
    expect(languageForPath("Makefile")).toBe("bash");
    expect(languageForPath("kv_cache.rs")).toBe("rust");
  });

  test("--dir blocks dotfiles, secret/key files, gitignored files, and prioritizes src code over root docs", () => {
    const root = tempDir();
    gitIn(root, "init");
    gitIn(root, "config", "commit.gpgsign", "false");
    writeFileSync(join(root, ".gitignore"), "ignored_dir/\n*.log\nlocal_notes.py\n");
    writeFileSync(join(root, ".env"), "SECRET=123\n");
    writeFileSync(join(root, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n");
    writeFileSync(join(root, "private.key"), "secret-key-material\n");
    writeFileSync(join(root, "CHANGELOG.md"), `${"x".repeat(30_000)}\n`);
    writeFileSync(join(root, "README.md"), "# My Project\n");
    writeFileSync(join(root, "local_notes.py"), "secret_note = 1\n");
    mkdirSync(join(root, "ignored_dir"));
    writeFileSync(join(root, "ignored_dir", "hidden.py"), "x = 1\n");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "core.py"), "def core():\n    return 42\n");
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "tests", "core_test.py"), "assert True\n");

    const loaded = loadSources({ dir: "." }, root);
    const paths = loaded.sources.map((s) => s.path);
    // Real src code loads first, ahead of tests and README; CHANGELOG, dotfiles, secrets, and gitignored files are excluded.
    expect(paths).toEqual(["src/core.py", "tests/core_test.py", "README.md"]);
    for (const bad of [
      ".env",
      ".npmrc",
      "private.key",
      "CHANGELOG.md",
      "local_notes.py",
      "ignored_dir/hidden.py",
    ]) {
      expect(paths).not.toContain(bad);
    }
  });

  test("respects --max-kb budget and ranks real source files on a non-git directory too", () => {
    const root = tempDir();
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "export const x = 1;\n");
    writeFileSync(join(root, ".env"), "SECRET=nope\n");
    writeFileSync(join(root, "CHANGELOG.md"), "big changelog\n");
    writeFileSync(join(root, "src", "a.py"), `${"a = 1\n".repeat(400)}`);
    writeFileSync(join(root, "src", "b.py"), `${"b = 2\n".repeat(400)}`);
    writeFileSync(join(root, "src", "img.png"), Buffer.from([0x89, 0x50, 0x00, 0x47]));

    const loaded = loadSources({ dir: ".", maxKb: 2 }, root);
    expect(loaded.sources.map((s) => s.path)).toEqual(["src/a.py"]);
    expect(loaded.truncated).toBe(true);
    expect(loaded.skipped).toContain("src/b.py");
  });

  test("loads uncommitted, branch-name (--diff main), and commit-range diffs from a git repo", () => {
    const root = tempDir();
    gitIn(root, "init", "-b", "main");
    gitIn(root, "config", "commit.gpgsign", "false");
    writeFileSync(join(root, "calc.py"), "def add(a, b):\n    return a + b\n");
    gitIn(root, "add", "calc.py");
    gitIn(root, "commit", "-m", "init");

    gitIn(root, "checkout", "-b", "feature");
    writeFileSync(join(root, "calc.py"), "def add(a, b):\n    return a - b\n");
    const dirty = loadSources({ diff: true }, root);
    expect(dirty.sources[0]?.language).toBe("diff");
    expect(dirty.sources[0]?.content).toContain("-    return a + b");
    expect(dirty.sources[0]?.content).toContain("+    return a - b");

    gitIn(root, "add", "calc.py");
    gitIn(root, "commit", "-m", "bug");
    // Branch names (`main`), tags, `HEAD~1`, and ranges all resolve as git revs; plain topics do not.
    expect(looksLikeGitRev("main", root)).toBe(true);
    expect(looksLikeGitRev("HEAD~1", root)).toBe(true);
    expect(looksLikeGitRev("HEAD~1..HEAD", root)).toBe(true);
    expect(looksLikeGitRev("main...HEAD", root)).toBe(true);
    expect(looksLikeGitRev("Auth refactor", root)).toBe(false);
    expect(looksLikeGitRev("binary", root)).toBe(false);

    const byBranch = loadSources({ diff: "main" }, root);
    expect(byBranch.derivedTopic).toBe("Git diff main");
    expect(byBranch.sources[0]?.content).toContain("+    return a - b");

    const explicit = loadSources({ diff: "HEAD~1..HEAD" }, root);
    expect(explicit.derivedTopic).toBe("Git diff HEAD~1..HEAD");
    expect(explicit.sources[0]?.content).toContain("-    return a + b");
  });
});
