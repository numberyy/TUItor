import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { languageForPath, loadSources, looksLikeGitRev } from "../src/sources";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tuitor-sources-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("loadSources — --file, --dir, and --diff", () => {
  test("loads single and multiple files with detected languages and rejects binaries or directories", () => {
    const root = tempDir();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "attn.py"), "def sdpa(q, k, v):\n    return q @ k.T\n");
    writeFileSync(join(root, "src", "kernel.cu"), "__global__ void k() {}\n");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));

    const one = loadSources({ files: ["src/attn.py"] }, root);
    expect(one.sources).toEqual([
      {
        path: "src/attn.py",
        language: "python",
        content: "def sdpa(q, k, v):\n    return q @ k.T\n",
      },
    ]);
    expect(one.derivedTopic).toBe("attn.py");
    expect(one.notice).toContain("grounded in 1 source (src/attn.py;");

    const two = loadSources({ files: ["src/attn.py", "src/kernel.cu"] }, root);
    expect(two.sources.map((s) => [s.path, s.language])).toEqual([
      ["src/attn.py", "python"],
      ["src/kernel.cu", "cuda"],
    ]);
    expect(two.derivedTopic).toBe("attn.py and kernel.cu");

    expect(() => loadSources({ files: ["bin.dat"] }, root)).toThrow("binary");
    expect(() => loadSources({ files: ["src"] }, root)).toThrow("use --dir");
    expect(() => loadSources({ files: ["missing.py"] }, root)).toThrow("not found");
    expect(languageForPath("Makefile")).toBe("bash");
    expect(languageForPath("kv_cache.rs")).toBe("rust");
  });

  test("walks --dir deterministically while skipping junk dirs, lockfiles, and binaries", () => {
    const root = tempDir();
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(join(root, "pkg"), { recursive: true });
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "export const x = 1;\n");
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "bun.lock"), "{}\n");
    writeFileSync(join(root, "pkg", "b.py"), "x = 2\n");
    writeFileSync(join(root, "pkg", "a.py"), "x = 1\n");
    writeFileSync(join(root, "pkg", "img.png"), Buffer.from([0x89, 0x50, 0x00, 0x47]));

    const loaded = loadSources({ dir: "." }, root);
    expect(loaded.sources.map((s) => s.path)).toEqual(["pkg/a.py", "pkg/b.py"]);
    expect(loaded.skipped).toEqual(["img.png"]);
    expect(loaded.notice).toContain("1 skipped");
  });

  test("loads uncommitted and commit-range --diff from a git repo and detects git rev arguments", () => {
    const root = tempDir();
    const git = (...args: string[]) => {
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
    };
    git("init");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(root, "calc.py"), "def add(a, b):\n    return a + b\n");
    git("add", "calc.py");
    git("commit", "-m", "init");

    writeFileSync(join(root, "calc.py"), "def add(a, b):\n    return a - b\n");
    const dirty = loadSources({ diff: true }, root);
    expect(dirty.sources[0]?.language).toBe("diff");
    expect(dirty.sources[0]?.content).toContain("-    return a + b");
    expect(dirty.sources[0]?.content).toContain("+    return a - b");

    git("add", "calc.py");
    git("commit", "-m", "bug");
    expect(looksLikeGitRev("HEAD~1", root)).toBe(true);
    expect(looksLikeGitRev("HEAD~1..HEAD", root)).toBe(true);
    expect(looksLikeGitRev("Auth refactor", root)).toBe(false);

    const lastCommit = loadSources({ diff: true }, root);
    expect(lastCommit.sources[0]?.content).toContain("+    return a - b");
    const explicit = loadSources({ diff: "HEAD~1..HEAD" }, root);
    expect(explicit.derivedTopic).toBe("Git diff HEAD~1..HEAD");
    expect(explicit.sources[0]?.content).toContain("-    return a + b");
  });
});
