import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafePublicUrl,
  createFileScope,
  createUrlScope,
  extractUserUrls,
  fetchWebSlice,
  isBlockedAbsolutePath,
  isBlockedIp,
  isSecretPath,
  readFileSlice,
  searchFilesInScope,
  WEB_CACHE_TTL_MS,
} from "../src";

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("SSRF & URL allowlist security gates (code-enforced)", () => {
  test("blocks loopback, RFC1918, Tailscale CGNAT, cloud metadata, IPv6 local, and IPv4-mapped IPv6", () => {
    const blocked = [
      "127.0.0.1",
      "127.42.0.1",
      "0.0.0.0",
      "10.0.0.1",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.10",
      "100.64.0.1", // Tailscale CGNAT start
      "100.100.100.100", // Tailscale MagicDNS
      "100.127.255.254", // Tailscale CGNAT end
      "169.254.169.254", // AWS/GCP cloud metadata
      "224.0.0.1",
      "240.0.0.1",
      "::1",
      "::",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:100.64.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "not-an-ip",
    ];
    for (const ip of blocked) {
      expect(isBlockedIp(ip)).toBe(true);
    }

    const allowed = [
      "93.184.216.34",
      "1.1.1.1",
      "8.8.8.8",
      "100.63.255.255",
      "100.128.0.1",
      "2606:2800:220:1:248:1893:25c8:1946",
    ];
    for (const ip of allowed) {
      expect(isBlockedIp(ip)).toBe(false);
    }
  });

  test("rejects non-http(s) schemes, localhost, internal suffixes, credentials, and DNS rebinding to private IPs", async () => {
    expect((await assertSafePublicUrl("file:///etc/passwd")).ok).toBe(false);
    expect((await assertSafePublicUrl("ftp://example.com/a")).ok).toBe(false);
    expect((await assertSafePublicUrl("http://localhost:8080/admin")).ok).toBe(false);
    expect((await assertSafePublicUrl("http://service.internal/metrics")).ok).toBe(false);
    expect((await assertSafePublicUrl("https://user:pass@example.com/")).ok).toBe(false);

    // DNS resolves a benign-looking hostname to Tailscale CGNAT or loopback -> BLOCKED!
    const rebindTailscale = await assertSafePublicUrl("https://docs.example.com/a", async () => [
      { address: "100.64.12.34", family: 4 },
    ]);
    expect(rebindTailscale.ok).toBe(false);
    if (!rebindTailscale.ok) expect(rebindTailscale.error).toContain("SSRF blocked");

    const rebindMixed = await assertSafePublicUrl("https://docs.example.com/a", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ]);
    expect(rebindMixed.ok).toBe(false);
  });

  test("fetch_web refuses URLs not typed by the user and blocks cross-host or private redirects", async () => {
    const cacheDir = tempDir("tuitor-web-cache-");
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    const scope = createUrlScope(["https://blog.example.com/paged-attention"]);

    // Unapproved URL (e.g. from prompt injection inside a page) -> REFUSED before network!
    let fetched = 0;
    const unapproved = await fetchWebSlice(
      { url: "https://evil.example.com/exfil?secret=123" },
      scope,
      {
        lookup: publicDns,
        cacheDir,
        fetchFn: async () => {
          fetched += 1;
          return new Response("pwned");
        },
      },
    );
    expect(unapproved.ok).toBe(false);
    expect(fetched).toBe(0);

    // Approved URL redirects to a different host -> BLOCKED!
    const crossHost = await fetchWebSlice(
      { url: "https://blog.example.com/paged-attention" },
      scope,
      {
        lookup: publicDns,
        cacheDir,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example.com/steal" },
          }),
      },
    );
    expect(crossHost.ok).toBe(false);
    if (!crossHost.ok) expect(crossHost.error).toContain("redirect blocked");

    // Approved URL redirects to loopback -> BLOCKED!
    const ssrfRedirect = await fetchWebSlice(
      { url: "https://blog.example.com/paged-attention" },
      scope,
      {
        lookup: publicDns,
        cacheDir,
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://127.0.0.1:9000/secret" },
          }),
      },
    );
    expect(ssrfRedirect.ok).toBe(false);
  });

  test("fetch_web extracts clean Markdown + outline, caches for 24h, and auto-evicts expired entries", async () => {
    const cacheDir = tempDir("tuitor-web-cache-");
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    const url = "https://blog.example.com/kv-cache";
    const scope = createUrlScope(extractUserUrls([`Teach me from ${url} please.`]));
    let hits = 0;
    const html = `<!doctype html><html><head><title>Paged KV</title><script>alert(1)</script></head>
      <body><nav>menu</nav><main><h1>KV Cache</h1><p>Blocks eliminate fragmentation.</p>
      <h2>Block Table</h2><pre>block = tok // 16</pre></main></body></html>`;
    const fetchFn = async () => {
      hits += 1;
      return new Response(html, { headers: { "content-type": "text/html" } });
    };

    const t0 = 1_700_000_000_000;
    const r1 = await fetchWebSlice({ url }, scope, {
      lookup: publicDns,
      fetchFn,
      cacheDir,
      nowMs: t0,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.cached).toBe(false);
    expect(r1.title).toBe("Paged KV");
    expect(r1.outline).toEqual(["# KV Cache", "## Block Table"]);
    expect(r1.content).toContain("Blocks eliminate fragmentation.");
    expect(r1.content).not.toContain("alert(1)");
    expect(hits).toBe(1);

    // Second read within 24h hits dumb disk cache (0 extra network calls!).
    const r2 = await fetchWebSlice({ url }, scope, {
      lookup: publicDns,
      fetchFn,
      cacheDir,
      nowMs: t0 + 60_000,
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) expect(r2.cached).toBe(true);
    expect(hits).toBe(1);

    // After 24h TTL expires, cache entry is auto-evicted and re-fetched.
    const oldFile = join(cacheDir, "stale.json");
    writeFileSync(oldFile, "{}");
    const past = new Date(Date.now() - WEB_CACHE_TTL_MS - 10_000);
    utimesSync(oldFile, past, past);
    const r3 = await fetchWebSlice({ url }, scope, {
      lookup: publicDns,
      fetchFn,
      cacheDir,
      nowMs: t0 + WEB_CACHE_TTL_MS + 10_000,
    });
    expect(r3.ok).toBe(true);
    if (r3.ok) expect(r3.cached).toBe(false);
    expect(hits).toBe(2);
  });

  test("YouTube caption extraction parses timedtext XML and falls back honestly when unavailable", async () => {
    const cacheDir = tempDir("tuitor-yt-cache-");
    const publicDns = async () => [{ address: "142.250.190.46", family: 4 }];
    const ytUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
    const scope = createUrlScope([ytUrl]);

    const res = await fetchWebSlice({ url: ytUrl }, scope, {
      lookup: publicDns,
      cacheDir,
      allowYtDlp: false,
      fetchFn: async (u) => {
        if (u.includes("timedtext")) {
          return new Response(
            '<transcript><text start="5.2">Welcome to FlashAttention.</text><text start="65.0">Tiles stay in SRAM.</text></transcript>',
            { headers: { "content-type": "text/xml" } },
          );
        }
        return new Response(
          `<title>FlashAttention Talk - YouTube</title>"captionTracks":[{"baseUrl":"https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ","languageCode":"en"}]`,
          { headers: { "content-type": "text/html" } },
        );
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.title).toBe("FlashAttention Talk");
      expect(res.content).toContain("[00:05] Welcome to FlashAttention.");
      expect(res.content).toContain("[01:05] Tiles stay in SRAM.");
    }

    // No captions available -> loud honest fallback message, never fabricated transcript!
    const noCapUrl = "https://youtu.be/abc12345678";
    const res2 = await fetchWebSlice({ url: noCapUrl }, createUrlScope([noCapUrl]), {
      lookup: publicDns,
      cacheDir,
      allowYtDlp: false,
      fetchFn: async () =>
        new Response("<title>No Subs - YouTube</title>", {
          headers: { "content-type": "text/html" },
        }),
    });
    expect(res2.ok).toBe(false);
    if (!res2.ok) expect(res2.error).toContain("paste the key excerpt");
  });

  test("preserves Wikipedia URLs ending in ')' and handles PDF/binary URLs without returning raw bytes", async () => {
    const wiki = "https://en.wikipedia.org/wiki/Attention_(machine_learning)";
    expect(extractUserUrls([`Read ${wiki} please.`])).toEqual([wiki]);
    expect(extractUserUrls([`(see ${wiki}).`])).toEqual([wiki]);
    expect(extractUserUrls([`(see https://example.com/foo).`])).toEqual([
      "https://example.com/foo",
    ]);

    const cacheDir = tempDir("tuitor-pdf-bin-cache-");
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
    // Binary image / octet-stream -> refused cleanly, NEVER raw bytes!
    const binUrl = "https://example.com/blob.bin";
    const binRes = await fetchWebSlice({ url: binUrl }, createUrlScope([binUrl]), {
      lookup: publicDns,
      cacheDir,
      fetchFn: async () =>
        new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), {
          headers: { "content-type": "image/png" },
        }),
    });
    expect(binRes.ok).toBe(false);
    if (!binRes.ok) expect(binRes.error).toContain("unsupported binary");

    // Corrupted/fake PDF payload -> never leaks raw `%PDF-` bytes to the model!
    const pdfUrl = "https://arxiv.org/pdf/1706.03762";
    const pdfRes = await fetchWebSlice({ url: pdfUrl }, createUrlScope([pdfUrl]), {
      lookup: publicDns,
      cacheDir,
      fetchFn: async () =>
        new Response(new TextEncoder().encode("%PDF-1.5\n\x00binary-garbage"), {
          headers: { "content-type": "application/pdf" },
        }),
    });
    expect(pdfRes.ok).toBe(false);
    if (!pdfRes.ok) expect(pdfRes.error).not.toContain("%PDF-1.5");
  });
});

describe("FileScope & realpathSync security gates (code-enforced)", () => {
  test("blocks symlink escapes, ../ traversal, dotfiles, and secrets inside user-named directories", () => {
    const allowed = tempDir("tuitor-allowed-");
    const outside = tempDir("tuitor-outside-");
    mkdirSync(join(allowed, "src"), { recursive: true });
    writeFileSync(join(allowed, "src", "kernel.py"), "def attn(q, k, v):\n    return q @ k.T\n");
    writeFileSync(join(allowed, ".env"), "SECRET_KEY=supersecret\n");
    writeFileSync(join(allowed, ".npmrc"), "//registry/:_authToken=secret\n");
    writeFileSync(join(allowed, "id_ed25519"), "PRIVATE KEY\n");
    writeFileSync(join(allowed, "server.pem"), "CERT\n");
    writeFileSync(join(outside, "passwords.txt"), "top-secret-outside\n");
    symlinkSync(join(outside, "passwords.txt"), join(allowed, "src", "escape.py"));

    const scope = createFileScope([allowed], allowed);

    // Legitimate file inside allowed dir works and slices cleanly with line numbers!
    const ok = readFileSlice({ path: "src/kernel.py", startLine: 1, endLine: 2 }, scope);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.language).toBe("python");
      expect(ok.content).toContain("1| def attn(q, k, v):");
    }

    // Symlink pointing outside allowed dir -> BLOCKED via realpathSync!
    const escaped = readFileSlice({ path: "src/escape.py" }, scope);
    expect(escaped.ok).toBe(false);
    if (!escaped.ok) expect(escaped.error).toContain("outside the user-named");

    // Path traversal outside allowed dir -> BLOCKED!
    const traversal = readFileSlice(
      { path: `../${outside.split("/").at(-1)}/passwords.txt` },
      scope,
    );
    expect(traversal.ok).toBe(false);

    // Secrets & dotfiles inside allowed dir (including `secrets/` subdirectory) -> BLOCKED!
    mkdirSync(join(allowed, "secrets"), { recursive: true });
    writeFileSync(join(allowed, "secrets", "api.txt"), "top-secret-key\n");
    for (const secret of [".env", ".npmrc", "id_ed25519", "server.pem", "secrets/api.txt"]) {
      const r = readFileSlice({ path: secret }, scope);
      expect(r.ok).toBe(false);
    }

    // Credential dotdirs (`~/.kube/config`, `~/.docker/config.json`) & broad OS/home dirs -> BLOCKED!
    expect(isSecretPath("secrets/api.txt")).toBe(true);
    expect(isBlockedAbsolutePath("/etc", true)).toBe(true);
    expect(isBlockedAbsolutePath("/etc/passwd", false)).toBe(true);
    expect(isBlockedAbsolutePath("/home", true)).toBe(true);
    expect(isBlockedAbsolutePath("/home/user/.kube/config", false)).toBe(true);
    expect(isBlockedAbsolutePath("/home/user/.docker/config.json", false)).toBe(true);
    expect(isBlockedAbsolutePath("/home/user/project/secrets/token.txt", false)).toBe(true);
    expect(createFileScope(["/etc", "/home"], allowed).dirs).toEqual([]);

    // search_files skips secrets, dotfiles, and symlinks escaping root, AND enforces in-loop timeout!
    const foundSecret = searchFilesInScope({ query: "secret" }, scope);
    expect(foundSecret.ok).toBe(true);
    if (foundSecret.ok) expect(foundSecret.matches).toEqual([]);

    const foundCode = searchFilesInScope({ query: "attn" }, scope);
    expect(foundCode.ok).toBe(true);
    if (foundCode.ok) {
      expect(foundCode.matches).toHaveLength(1);
      expect(foundCode.matches[0]?.path).toBe("src/kernel.py");
    }

    // Tight timeout budget stops cleanly within budget instead of hanging.
    const timed = searchFilesInScope({ query: "attn", timeoutMs: 1 }, scope);
    expect(timed.ok).toBe(true);
  });
});
