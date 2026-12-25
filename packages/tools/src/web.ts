import { createHash } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

// Code-enforced web/article/ArXiv/GitHub/YouTube fetcher (Spec 20 PR 3).
// Security invariants enforced strictly in code (never delegated to LLM prompts):
// 1. ONLY URLs that appeared verbatim in the user's topic or messages are fetchable (`UrlScope`).
//    Prompt-injection links inside fetched pages can NEVER trigger egress to another URL.
// 2. DNS-resolved SSRF blocklist rejects loopback (127/8, ::1), RFC1918 (10/8, 172.16/12, 192.168/16),
//    Tailscale/CGNAT (100.64/10), link-local & cloud metadata (169.254/16, fe80::/10), ULA (fc00::/7),
//    IPv4-mapped IPv6 addresses, and non-http/https schemes on BOTH initial request AND every redirect hop.
// 3. Manual redirect handling follows only same-host redirects (or youtu.be -> youtube.com), max 3 hops.
// 4. Dumb 24h TTL auto-evicted byte cache in $XDG_CACHE_HOME/tuitor/web/ — ZERO SourceStore DB!

export const MAX_WEB_CHARS = 3_500;
export const MAX_WEB_BYTES = 2 * 1024 * 1024; // 2 MiB raw download cap
export const WEB_TIMEOUT_MS = 25_000;
export const WEB_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_REDIRECTS = 3;

export type DnsLookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: DnsLookupFn = (hostname) => dnsLookup(hostname, { all: true });

// Check whether a single IPv4 or IPv6 address belongs to any private, loopback, Tailscale/CGNAT,
// link-local/metadata, multicast, or reserved range.
export function isBlockedIp(raw: string): boolean {
  const ip = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const version = isIP(ip);
  if (version === 0) return true; // Invalid IP -> fail closed!

  if (version === 4) {
    return isBlockedIpv4(ip);
  }

  // IPv6 checks
  const stripped = ip.split("%")[0] ?? ip;
  if (stripped === "::" || stripped === "::1") return true;

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (stripped.startsWith("::ffff:")) {
    const tail = stripped.slice("::ffff:".length);
    if (isIP(tail) === 4) return isBlockedIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1] ?? "0", 16);
      const lo = Number.parseInt(hexMatch[2] ?? "0", 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(v4);
    }
    return true;
  }

  // Expand first 16-bit hextet for prefix checks:
  // fc00::/7 (Unique Local Addresses: fc00..fdff)
  // fe80::/10 (Link-Local: fe80..febf)
  // ff00::/8 (Multicast: ff00..ffff)
  // 0000::/8 (unspecified / deprecated IPv4-compatible)
  const firstHex = stripped.startsWith(":")
    ? 0
    : Number.parseInt(stripped.split(":")[0] ?? "0", 16);
  if (!Number.isFinite(firstHex)) return true;
  if ((firstHex & 0xff00) === 0x0000) return true; // 0000::/8
  if ((firstHex & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstHex & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHex & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (Tailscale / CGNAT!)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a >= 224) return true; // Multicast (224/4) & reserved (240/4)
  return false;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

// Validate scheme, hostname, and DNS-resolved IP addresses against the SSRF blocklist.
export async function assertSafePublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultLookup,
): Promise<{ ok: true; url: URL } | { ok: false; error: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: `invalid URL: "${rawUrl}"` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: `blocked URL scheme "${url.protocol}" (only http/https allowed)` };
  }
  if (url.username || url.password) {
    return { ok: false, error: "URLs with embedded credentials are blocked" };
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return { ok: false, error: `blocked private/local host "${host}"` };
  }
  if (isIP(host) !== 0) {
    if (isBlockedIp(host)) {
      return { ok: false, error: `blocked private/reserved IP address "${host}"` };
    }
    return { ok: true, url };
  }
  let records: { address: string; family: number }[];
  try {
    records = await lookupFn(host);
  } catch (e) {
    return { ok: false, error: `DNS lookup failed for "${host}": ${(e as Error).message}` };
  }
  if (records.length === 0) {
    return { ok: false, error: `DNS returned no addresses for "${host}"` };
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      return {
        ok: false,
        error: `SSRF blocked: "${host}" resolved to private/reserved IP ${rec.address}`,
      };
    }
  }
  return { ok: true, url };
}

export function normalizeUrlKey(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    u.hash = "";
    // Normalize trailing slash on bare origins.
    return u.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

export type UrlScope = {
  readonly allowed: ReadonlySet<string>;
};

export function createUrlScope(urls: readonly string[]): UrlScope {
  const allowed = new Set<string>();
  for (const raw of urls) {
    const key = normalizeUrlKey(raw);
    if (key) allowed.add(key);
  }
  return { allowed };
}

const URL_TRAIL_PUNCT = new Set([",", ".", ";", ":", "!", "?"]);

// Balanced-parenthesis trailing punctuation trimmer: preserves Wikipedia-style URLs ending in `)`
// such as `https://en.wikipedia.org/wiki/Attention_(machine_learning)` while still trimming outer
// wrapper parentheses like `(see https://example.com/foo)`.
function trimTrailingUrlPunct(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1] ?? "";
    if (URL_TRAIL_PUNCT.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")") {
      let opens = 0;
      let closes = 0;
      for (let i = 0; i < end; i++) {
        if (raw[i] === "(") opens += 1;
        else if (raw[i] === ")") closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return raw.slice(0, end);
}

// Extract verbatim http(s) URLs explicitly typed by the user in their topic or messages.
export function extractUserUrls(texts: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    const matches = text.match(/https?:\/\/[^\s<>'"`]+/gi) ?? [];
    for (const raw of matches) {
      const cleaned = trimTrailingUrlPunct(raw);
      const key = normalizeUrlKey(cleaned);
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push(cleaned);
      }
    }
  }
  return out;
}

function sameRedirectFamily(fromHost: string, toHost: string): boolean {
  const a = fromHost.toLowerCase().replace(/^www\./, "");
  const b = toHost.toLowerCase().replace(/^www\./, "");
  if (a === b) return true;
  if (a === "youtu.be" && (b === "youtube.com" || b === "m.youtube.com")) return true;
  if (a === "arxiv.org" && b === "export.arxiv.org") return true;
  if (a === "github.com" && b === "raw.githubusercontent.com") return true;
  return false;
}

// --- Dumb 24h TTL Auto-Evicted Byte Cache (ZERO SourceStore DB!) --------------------------------

function cacheDirFor(overrideDir?: string): string {
  if (overrideDir) return overrideDir;
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg && xdg.trim().length > 0) return join(xdg, "tuitor", "web");
  const home = homedir();
  return home ? join(home, ".cache", "tuitor", "web") : join(tmpdir(), "tuitor-web-cache");
}

function cachePathFor(urlKey: string, dir: string): string {
  const hash = createHash("sha256").update(urlKey).digest("hex").slice(0, 32);
  return join(dir, `${hash}.json`);
}

type CachedEntry = {
  url: string;
  fetchedAtMs: number;
  title: string;
  outline: string[];
  text: string;
};

function readCache(urlKey: string, dir: string, nowMs: number): CachedEntry | undefined {
  const file = cachePathFor(urlKey, dir);
  if (!existsSync(file)) return undefined;
  try {
    const st = statSync(file);
    if (nowMs - st.mtimeMs > WEB_CACHE_TTL_MS) {
      rmSync(file, { force: true });
      return undefined;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as CachedEntry;
    if (nowMs - parsed.fetchedAtMs > WEB_CACHE_TTL_MS) {
      rmSync(file, { force: true });
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function writeCache(urlKey: string, entry: CachedEntry, dir: string, nowMs: number): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(cachePathFor(urlKey, dir), JSON.stringify(entry), { mode: 0o600 });
    // Opportunistically evict expired cache entries (> 24h) so cache stays bounded and dumb.
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const p = join(dir, name);
      try {
        if (nowMs - statSync(p).mtimeMs > WEB_CACHE_TTL_MS) rmSync(p, { force: true });
      } catch {}
    }
  } catch {
    // Cache failures are non-fatal.
  }
}

// --- HTML & YouTube Extraction ------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&nbsp;": " ",
};

// Single-pass entity decoding (never double-unescapes sequences like `&amp;lt;`).
function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|#39|nbsp|#\d+|#x[0-9a-f]+);/gi, (m) => {
    const lower = m.toLowerCase();
    const named = NAMED_ENTITIES[lower];
    if (named !== undefined) return named;
    if (lower.startsWith("&#x")) {
      const code = Number.parseInt(lower.slice(3, -1), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    if (lower.startsWith("&#")) {
      const code = Number.parseInt(lower.slice(2, -1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

// Linear O(n) HTML/XML tag stripper (never uses nested/backtracking tag regexes).
function stripAngleTags(input: string, replacement = " "): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const lt = input.indexOf("<", i);
    if (lt < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, lt);
    const gt = input.indexOf(">", lt + 1);
    if (gt < 0) {
      out += input.slice(lt);
      break;
    }
    out += replacement;
    i = gt + 1;
  }
  return out;
}

function stripDelimited(input: string, open: string, close: string, replacement: string): string {
  const lower = input.toLowerCase();
  const openLower = open.toLowerCase();
  const closeLower = close.toLowerCase();
  let out = "";
  let i = 0;
  while (i < input.length) {
    const start = lower.indexOf(openLower, i);
    if (start < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, start);
    const end = lower.indexOf(closeLower, start + openLower.length);
    if (end < 0) {
      out += replacement;
      break;
    }
    out += replacement;
    i = end + closeLower.length;
  }
  return out;
}

const SKIP_HTML_TAGS = [
  "script",
  "style",
  "noscript",
  "svg",
  "nav",
  "footer",
  "aside",
  "header",
] as const;

function stripSkippedHtmlBlocks(html: string): string {
  let cleaned = stripDelimited(html, "<!--", "-->", " ");
  for (const tag of SKIP_HTML_TAGS) {
    const lower = cleaned.toLowerCase();
    const openPrefix = `<${tag}`;
    const closeToken = `</${tag}`;
    let out = "";
    let i = 0;
    while (i < cleaned.length) {
      const start = lower.indexOf(openPrefix, i);
      if (start < 0) {
        out += cleaned.slice(i);
        break;
      }
      const nextCh = lower[start + openPrefix.length] ?? "";
      if (
        nextCh &&
        nextCh !== ">" &&
        nextCh !== " " &&
        nextCh !== "\t" &&
        nextCh !== "\n" &&
        nextCh !== "\r" &&
        nextCh !== "/"
      ) {
        out += cleaned.slice(i, start + openPrefix.length);
        i = start + openPrefix.length;
        continue;
      }
      out += cleaned.slice(i, start);
      const closeStart = lower.indexOf(closeToken, start + openPrefix.length);
      if (closeStart < 0) {
        out += "\n";
        break;
      }
      const closeEnd = lower.indexOf(">", closeStart + closeToken.length);
      out += "\n";
      i = closeEnd < 0 ? cleaned.length : closeEnd + 1;
    }
    cleaned = out;
  }
  return cleaned;
}

function extractFirstTagInner(html: string, tag: string): string | undefined {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}`;
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf(open, pos);
    if (start < 0) return undefined;
    const after = lower[start + open.length] ?? "";
    if (after !== ">" && after !== " " && after !== "\t" && after !== "\n" && after !== "\r") {
      pos = start + open.length;
      continue;
    }
    const openEnd = lower.indexOf(">", start + open.length);
    if (openEnd < 0) return undefined;
    const closeStart = lower.indexOf(close, openEnd + 1);
    if (closeStart < 0) return undefined;
    return html.slice(openEnd + 1, closeStart);
  }
  return undefined;
}

function replacePairedTag(html: string, tag: string, render: (inner: string) => string): string {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}`;
  let out = "";
  let i = 0;
  while (i < html.length) {
    const start = lower.indexOf(open, i);
    if (start < 0) {
      out += html.slice(i);
      break;
    }
    const after = lower[start + open.length] ?? "";
    if (after !== ">" && after !== " " && after !== "\t" && after !== "\n" && after !== "\r") {
      out += html.slice(i, start + open.length);
      i = start + open.length;
      continue;
    }
    const openEnd = lower.indexOf(">", start + open.length);
    if (openEnd < 0) {
      out += html.slice(i);
      break;
    }
    const closeStart = lower.indexOf(close, openEnd + 1);
    if (closeStart < 0) {
      out += html.slice(i);
      break;
    }
    const closeEnd = lower.indexOf(">", closeStart + close.length);
    out += html.slice(i, start);
    out += render(html.slice(openEnd + 1, closeStart));
    i = closeEnd < 0 ? html.length : closeEnd + 1;
  }
  return out;
}

export function htmlToMarkdown(html: string): { title: string; outline: string[]; text: string } {
  const rawTitle = extractFirstTagInner(html, "title");
  const title = rawTitle ? decodeEntities(rawTitle).replace(/\s+/g, " ").trim() : "";

  let cleaned = stripSkippedHtmlBlocks(html);

  const outlineHits: { pos: number; line: string }[] = [];
  for (const lvl of [1, 2, 3, 4] as const) {
    const tag = `h${lvl}`;
    const lower = cleaned.toLowerCase();
    const open = `<${tag}`;
    const close = `</${tag}`;
    let out = "";
    let i = 0;
    while (i < cleaned.length) {
      const start = lower.indexOf(open, i);
      if (start < 0) {
        out += cleaned.slice(i);
        break;
      }
      const after = lower[start + open.length] ?? "";
      if (after !== ">" && after !== " " && after !== "\t" && after !== "\n" && after !== "\r") {
        out += cleaned.slice(i, start + open.length);
        i = start + open.length;
        continue;
      }
      const openEnd = lower.indexOf(">", start + open.length);
      if (openEnd < 0) {
        out += cleaned.slice(i);
        break;
      }
      const closeStart = lower.indexOf(close, openEnd + 1);
      if (closeStart < 0) {
        out += cleaned.slice(i);
        break;
      }
      const closeEnd = lower.indexOf(">", closeStart + close.length);
      const heading = decodeEntities(stripAngleTags(cleaned.slice(openEnd + 1, closeStart), " "))
        .replace(/\s+/g, " ")
        .trim();
      if (heading) outlineHits.push({ pos: start, line: `${"#".repeat(lvl)} ${heading}` });
      out += cleaned.slice(i, start);
      out += `\n\n${"#".repeat(lvl)} ${heading}\n\n`;
      i = closeEnd < 0 ? cleaned.length : closeEnd + 1;
    }
    cleaned = out;
  }
  const outline = outlineHits
    .sort((a, b) => a.pos - b.pos)
    .slice(0, 25)
    .map((h) => h.line);

  cleaned = replacePairedTag(cleaned, "pre", (inner) => {
    const code = decodeEntities(stripAngleTags(inner, "")).trim();
    return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
  });

  cleaned = cleaned
    .replace(/<li(?:\s[^>]*)?>/gi, "\n- ")
    .replace(/<\/(?:p|div|section|article|tr|blockquote)>/gi, "\n\n")
    .replace(/<br\s*\/?>/gi, "\n");
  cleaned = stripAngleTags(cleaned, " ");

  const text = decodeEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  return { title, outline, text };
}

export function extractYoutubeVideoId(url: URL): string | undefined {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.slice(1).split("/")[0] ?? "";
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined;
  }
  if (host === "youtube.com" || host === "m.youtube.com") {
    const v = url.searchParams.get("v");
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const m = /^\/(shorts|embed|live)\/([A-Za-z0-9_-]{11})/.exec(url.pathname);
    if (m?.[2]) return m[2];
  }
  return undefined;
}

function parseTimedTextXml(xml: string): string {
  const lines: string[] = [];
  const lower = xml.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf("<text", pos);
    if (start < 0) break;
    const openEnd = lower.indexOf(">", start + 5);
    if (openEnd < 0) break;
    const closeStart = lower.indexOf("</text>", openEnd + 1);
    if (closeStart < 0) break;
    const attrs = xml.slice(start + 5, openEnd);
    const startMatch = /start="([^"]+)"/i.exec(attrs);
    const secs = Math.floor(Number.parseFloat(startMatch?.[1] ?? "0"));
    const mm = String(Math.floor(secs / 60)).padStart(2, "0");
    const ss = String(secs % 60).padStart(2, "0");
    const body = decodeEntities(stripAngleTags(xml.slice(openEnd + 1, closeStart), " "))
      .replace(/\s+/g, " ")
      .trim();
    if (body) lines.push(`[${mm}:${ss}] ${body}`);
    pos = closeStart + 7;
  }
  return lines.join("\n");
}

function extractCaptionTracksJson(html: string): string | undefined {
  const marker = '"captionTracks":';
  const idx = html.indexOf(marker);
  if (idx < 0) return undefined;
  let i = idx + marker.length;
  while (i < html.length && (html[i] === " " || html[i] === "\t" || html[i] === "\n")) i += 1;
  if (html[i] !== "[") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let j = i; j < html.length; j++) {
    const ch = html[j];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return html.slice(i, j + 1);
    }
  }
  return undefined;
}

function stripYoutubeSuffix(title: string): string {
  const trimmed = title.trim();
  const lower = trimmed.toLowerCase();
  const suffix = "youtube";
  if (!lower.endsWith(suffix)) return trimmed;
  let cut = trimmed.length - suffix.length;
  while (cut > 0 && (trimmed[cut - 1] === " " || trimmed[cut - 1] === "\t")) cut -= 1;
  if (cut > 0 && trimmed[cut - 1] === "-") {
    cut -= 1;
    while (cut > 0 && (trimmed[cut - 1] === " " || trimmed[cut - 1] === "\t")) cut -= 1;
    return trimmed.slice(0, cut);
  }
  return trimmed;
}

function tryYtDlpTranscript(videoId: string): string | undefined {
  const tmpDir = join(tmpdir(), `tuitor-yt-${videoId}-${Date.now()}`);
  try {
    mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
    const proc = Bun.spawnSync(
      [
        "yt-dlp",
        "--skip-download",
        "--write-subs",
        "--write-auto-subs",
        "--sub-lang",
        "en.*",
        "--sub-format",
        "vtt",
        "-o",
        join(tmpDir, "cap.%(ext)s"),
        `https://www.youtube.com/watch?v=${videoId}`,
      ],
      { stdout: "pipe", stderr: "pipe", timeout: 20_000 },
    );
    if (proc.exitCode !== 0) return undefined;
    const vttFile = readdirSync(tmpDir).find((f) => f.endsWith(".vtt"));
    if (!vttFile) return undefined;
    const vtt = readFileSync(join(tmpDir, vttFile), "utf8");
    const lines = vtt
      .split("\n")
      .filter(
        (l) =>
          l.trim() &&
          !l.startsWith("WEBVTT") &&
          !l.startsWith("Kind:") &&
          !l.startsWith("Language:") &&
          !/^\d\d:\d\d/.test(l),
      )
      .map((l) => stripAngleTags(l, "").trim());
    // Deduplicate adjacent rolling auto-caption lines.
    const deduped: string[] = [];
    for (const l of lines) {
      if (l && deduped.at(-1) !== l) deduped.push(l);
    }
    return deduped.join("\n");
  } catch {
    return undefined;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

// --- Safe Bounded HTTP Fetch --------------------------------------------------------------------

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type FetchWebOptions = {
  lookup?: DnsLookupFn;
  fetchFn?: FetchLike;
  cacheDir?: string;
  nowMs?: number;
  allowYtDlp?: boolean;
};

export type FetchWebResult =
  | {
      ok: true;
      url: string;
      title: string;
      outline: string[];
      offset: number;
      totalChars: number;
      truncated: boolean;
      cached: boolean;
      content: string;
    }
  | { ok: false; error: string };

async function readBoundedBytes(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(await response.arrayBuffer()).slice(0, MAX_WEB_BYTES);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.byteLength > MAX_WEB_BYTES) {
      chunks.push(value.slice(0, MAX_WEB_BYTES - total));
      await reader.cancel();
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return merged;
}

function isPdfPayload(contentType: string, bytes: Uint8Array): boolean {
  if (contentType.toLowerCase().includes("application/pdf")) return true;
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

function isBinaryPayload(contentType: string, bytes: Uint8Array): boolean {
  const ct = contentType.toLowerCase();
  if (
    ct.startsWith("image/") ||
    ct.startsWith("audio/") ||
    ct.startsWith("video/") ||
    ct.startsWith("font/") ||
    ct.includes("application/octet-stream") ||
    ct.includes("application/zip") ||
    ct.includes("application/gzip")
  ) {
    return true;
  }
  const sample = Math.min(bytes.length, 8192);
  for (let i = 0; i < sample; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function extractPdfBytesText(
  bytes: Uint8Array,
): { ok: true; text: string } | { ok: false; error: string } {
  const tmpFile = join(
    tmpdir(),
    `tuitor-pdf-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`,
  );
  try {
    writeFileSync(tmpFile, bytes, { mode: 0o600 });
    const proc = Bun.spawnSync(["pdftotext", "-f", "1", "-l", "30", tmpFile, "-"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
    if (proc.exitCode !== 0) {
      return {
        ok: false,
        error:
          "could not extract text from PDF URL (install `pdftotext` from poppler-utils, or ask the learner to paste the key passage)",
      };
    }
    const text = new TextDecoder().decode(proc.stdout).replace(/\r\n/g, "\n").trim();
    if (!text) {
      return {
        ok: false,
        error:
          "PDF URL yielded no selectable text (may be scanned/image-only) — ask the learner to paste the relevant passage",
      };
    }
    return { ok: true, text };
  } catch {
    return {
      ok: false,
      error:
        "could not extract text from PDF URL (`pdftotext` unavailable) — ask the learner to paste the key passage",
    };
  } finally {
    rmSync(tmpFile, { force: true });
  }
}

async function safeGetBody(
  initialUrl: string,
  lookupFn: DnsLookupFn,
  fetchFn: FetchLike,
): Promise<
  { ok: true; finalUrl: URL; contentType: string; bytes: Uint8Array } | { ok: false; error: string }
> {
  let current = initialUrl;
  let originHost = "";
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const checked = await assertSafePublicUrl(current, lookupFn);
    if (!checked.ok) return checked;
    if (hop === 0) {
      originHost = checked.url.hostname;
    } else if (!sameRedirectFamily(originHost, checked.url.hostname)) {
      return {
        ok: false,
        error: `redirect blocked: "${originHost}" redirected to different host "${checked.url.hostname}"`,
      };
    }
    let res: Response;
    try {
      res = await fetchFn(checked.url.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(WEB_TIMEOUT_MS),
        headers: { "user-agent": "tuitor/0.5 (local-first learner tutor)" },
      });
    } catch (e) {
      return { ok: false, error: `fetch failed for "${checked.url}": ${(e as Error).message}` };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return { ok: false, error: `HTTP ${res.status} redirect with no Location header` };
      try {
        current = new URL(loc, checked.url).toString();
      } catch {
        return { ok: false, error: `invalid redirect Location "${loc}"` };
      }
      continue;
    }
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status} fetching "${checked.url}"` };
    }
    const contentType = res.headers.get("content-type") ?? "";
    const bytes = await readBoundedBytes(res);
    return { ok: true, finalUrl: checked.url, contentType, bytes };
  }
  return { ok: false, error: `too many redirects (>${MAX_REDIRECTS})` };
}

async function safeGetText(
  initialUrl: string,
  lookupFn: DnsLookupFn,
  fetchFn: FetchLike,
): Promise<
  { ok: true; finalUrl: URL; contentType: string; body: string } | { ok: false; error: string }
> {
  const res = await safeGetBody(initialUrl, lookupFn, fetchFn);
  if (!res.ok) return res;
  return {
    ok: true,
    finalUrl: res.finalUrl,
    contentType: res.contentType,
    body: new TextDecoder().decode(res.bytes),
  };
}

export async function fetchWebSlice(
  params: { url: string; offset?: number; maxChars?: number },
  scope: UrlScope,
  opts: FetchWebOptions = {},
): Promise<FetchWebResult> {
  const key = normalizeUrlKey(params.url);
  if (!key) return { ok: false, error: `invalid or unsupported URL: "${params.url}"` };
  if (!scope.allowed.has(key)) {
    return {
      ok: false,
      error: `access refused: "${params.url}" was not explicitly typed by the learner`,
    };
  }

  const lookupFn = opts.lookup ?? defaultLookup;
  const fetchFn = opts.fetchFn ?? fetch;
  const cacheDir = cacheDirFor(opts.cacheDir);
  const nowMs = opts.nowMs ?? Date.now();
  const maxChars = Math.min(
    MAX_WEB_CHARS,
    Math.max(200, Math.floor(params.maxChars ?? MAX_WEB_CHARS)),
  );
  const offset = Math.max(0, Math.floor(params.offset ?? 0));

  // Always run SSRF validation even before reading cache so blocked URLs can never slip through.
  const precheck = await assertSafePublicUrl(params.url, lookupFn);
  if (!precheck.ok) return precheck;

  let entry = readCache(key, cacheDir, nowMs);
  let cached = entry !== undefined;

  if (!entry) {
    const ytId = extractYoutubeVideoId(precheck.url);
    const fetchedRaw = await safeGetBody(precheck.url.toString(), lookupFn, fetchFn);
    if (!fetchedRaw.ok) return fetchedRaw;

    if (isPdfPayload(fetchedRaw.contentType, fetchedRaw.bytes)) {
      const pdf = extractPdfBytesText(fetchedRaw.bytes);
      if (!pdf.ok) return pdf;
      entry = { url: key, fetchedAtMs: nowMs, title: key, outline: ["PDF"], text: pdf.text };
    } else if (!ytId && isBinaryPayload(fetchedRaw.contentType, fetchedRaw.bytes)) {
      return {
        ok: false,
        error: `unsupported binary response (${fetchedRaw.contentType || "binary"}) for "${key}" — ask the learner for a text/HTML/PDF link or pasted excerpt`,
      };
    } else {
      const fetched = {
        ...fetchedRaw,
        body: new TextDecoder().decode(fetchedRaw.bytes),
      };
      if (ytId) {
        const rawYtTitle = extractFirstTagInner(fetched.body, "title");
        const title = rawYtTitle
          ? stripYoutubeSuffix(decodeEntities(rawYtTitle))
          : `YouTube ${ytId}`;
        let transcript: string | undefined;
        const tracksJson = extractCaptionTracksJson(fetched.body);
        if (tracksJson) {
          try {
            const tracks = JSON.parse(tracksJson) as { baseUrl?: string; languageCode?: string }[];
            const preferred =
              tracks.find((t) => t.languageCode?.startsWith("en") && t.baseUrl) ??
              tracks.find((t) => t.baseUrl);
            if (preferred?.baseUrl) {
              const capUrl = preferred.baseUrl.replace(/\\u0026/g, "&");
              const cap = await safeGetText(capUrl, lookupFn, fetchFn);
              if (cap.ok) {
                const parsed = parseTimedTextXml(cap.body);
                if (parsed.length > 0) transcript = parsed;
              }
            }
          } catch {
            // Fall through to yt-dlp fallback.
          }
        }
        if (!transcript && opts.allowYtDlp !== false) {
          transcript = tryYtDlpTranscript(ytId);
        }
        if (!transcript) {
          return {
            ok: false,
            error: `could not fetch captions for YouTube video "${title}" (${ytId}) — captions may be disabled or unavailable. Ask the learner to paste the key excerpt or timestamp notes instead.`,
          };
        }
        entry = { url: key, fetchedAtMs: nowMs, title, outline: ["Transcript"], text: transcript };
      } else if (
        fetched.contentType.includes("html") ||
        /^\s*<!doctype\s+html|<html[\s>]/i.test(fetched.body)
      ) {
        const md = htmlToMarkdown(fetched.body);
        entry = {
          url: key,
          fetchedAtMs: nowMs,
          title: md.title || key,
          outline: md.outline,
          text: md.text,
        };
      } else {
        const outline = fetched.body
          .split("\n")
          .filter((l) => /^#{1,4}\s+/.test(l))
          .slice(0, 25);
        entry = {
          url: key,
          fetchedAtMs: nowMs,
          title: key,
          outline,
          text: fetched.body.replace(/\r\n/g, "\n").trim(),
        };
      }
    }
    writeCache(key, entry, cacheDir, nowMs);
    cached = false;
  }

  const totalChars = entry.text.length;
  const safeOffset = Math.min(offset, totalChars);
  const slice = entry.text.slice(safeOffset, safeOffset + maxChars);
  const truncated = safeOffset + slice.length < totalChars;
  return {
    ok: true,
    url: entry.url,
    title: entry.title,
    outline: entry.outline,
    offset: safeOffset,
    totalChars,
    truncated,
    cached,
    content: slice,
  };
}
