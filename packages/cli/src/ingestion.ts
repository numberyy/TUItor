import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

// Source ingestion (ADR-0023): when `tuitor learn <arg>` resolves to a readable local file, the
// CLI teaches FROM that file instead of treating <arg> as a bare topic — and ingesting it restricts
// the session (origin "ingestion"), capping the trust ladder at T2 (ADR-0027). This module is the
// thin I/O boundary plus the one pure decision (buildLearnPlan), so the testable logic needs no
// socket or renderer; runLearn does only the restriction + learn + live-session wiring around it.

// The size cap on inlined material: it rides one prompt seed (the material is in the conversation,
// not the frozen prefix), so it stays small. Bytes, not characters. A file at or under the cap is
// inlined whole — that path is byte-identical to the original MVP. A file OVER the cap no longer
// gets blindly cut at the cap boundary: text is mechanically chunked (headings, then paragraphs)
// and compacted into a bounded EXTRACT — a structural outline plus the most content-dense chunks,
// with every elision named inline — so a real-sized source still yields a useful seed. No model
// calls, no embeddings: the extract is pure string mechanics, same trust semantics as before.
export const SOURCE_CAP_BYTES = 50_000;

// How much of an over-cap file we are willing to READ and chunk. This is the practical ceiling on
// source size (the seed stays capped at SOURCE_CAP_BYTES regardless): reading a whole multi-GB
// file into memory to extract 50 KB would be silly, so past this point we scan only the head and
// the extract note says so honestly. 4 MB is ~80x the old effective ceiling.
export const SCAN_CAP_BYTES = 4_000_000;

// Marker appended when material is cut without extraction: truncating silently is dishonest (the
// agent would teach from a half-file as if it were whole). Still used on the two paths where the
// extract cannot help: binary over-cap files (chunking bytes is meaningless) and the last-resort
// bound keeper inside buildSourceExtract.
const TRUNCATION_MARKER = "\n\n[…truncated]";

// Extract-path chunk granularity: paragraphs accumulate into chunks of roughly this many bytes.
// Small enough that a 50 KB budget fits ~10 distinct regions of the source (breadth beats one long
// run), large enough that a chunk carries a coherent thought. Monster paragraphs/lines are sliced
// at this many CHARACTERS (a slice of 4-byte code points can run to 4x the bytes — the assembly
// budget check below measures real bytes, so the bound still holds).
const CHUNK_TARGET_BYTES = 4_096;

// The outline is honesty, not a table of contents dump: a pathological source with hundreds of
// headings must not spend the whole budget on its outline, so we cap entries and say how many
// more exist.
const OUTLINE_MAX_ENTRIES = 60;
const OUTLINE_TITLE_MAX_CHARS = 80;

// A human label from a filename: drop the extension, turn -/_ runs into spaces. "rust-notes.md"
// -> "rust notes". The Track opens on this (its slug/topic is the human label, NOT the file path).
function labelFromFilename(filename: string): string {
  const stem = filename.slice(0, filename.length - extname(filename).length) || filename;
  // Fall back to the full filename when the stem collapses to empty (e.g. "___.md"), so the Track is
  // never opened on an empty label (which would slug to "untitled").
  return stem.replace(/[-_]+/g, " ").trim() || filename;
}

// Read at most `cap` bytes of a file without ever materializing the rest: the whole point of the
// scan cap is that a huge file must not be readFileSync'd into memory first. Short reads are
// looped (readSync may return fewer bytes than asked) — stopping early would silently hand the
// chunker a hole in the middle of the material.
function readCapped(path: string, size: number, cap: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const want = Math.min(size, cap);
    const buf = Buffer.allocUnsafe(want);
    let off = 0;
    while (off < want) {
      const n = readSync(fd, buf, off, want - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

// Binary sniff for the over-cap path: a NUL byte in the head means this is not text, so heading/
// paragraph chunking is meaningless — those files keep the old honest-truncation behavior instead
// of a garbage "extract". Accident detection only (a crafted file can dodge it); the trust model,
// not this sniff, is what contains untrusted content.
function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

// Human byte size for the extract's honesty notes: "412.3 KB", "1.2 MB". One place so the note and
// the elision markers cannot disagree on formatting.
function fmtBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
}

type Heading = { level: number; title: string };
// A chunk is one quotable slice of the source; headingIndex ties it back to the outline entry it
// falls under (null = preamble text before the first heading, or an unheaded source).
type SourceChunk = { text: string; headingIndex: number | null };

// Slice an oversize paragraph: first at line boundaries (accumulating lines up to the target),
// then — for a single monster line (minified/one-line sources) — at fixed character offsets. The
// fixed slice is the floor of the mechanical ladder: never pretty, never lossy.
function sliceOversize(paragraph: string): string[] {
  const out: string[] = [];
  let buf: string[] = [];
  let bufBytes = 0;
  const flush = () => {
    if (buf.length > 0) {
      out.push(buf.join("\n"));
      buf = [];
      bufBytes = 0;
    }
  };
  for (const line of paragraph.split("\n")) {
    if (line.length > CHUNK_TARGET_BYTES) {
      flush();
      for (let i = 0; i < line.length; i += CHUNK_TARGET_BYTES) {
        out.push(line.slice(i, i + CHUNK_TARGET_BYTES));
      }
      continue;
    }
    const b = Buffer.byteLength(line, "utf-8");
    if (bufBytes > 0 && bufBytes + b + 1 > CHUNK_TARGET_BYTES) flush();
    buf.push(line);
    bufBytes += b + 1;
  }
  flush();
  return out;
}

// Mechanical chunking, exported for tests. Two-level: split at ATX markdown headings when the
// source has at least two (so a lone `# comment` doesn't force "sections" onto plain prose), then
// accumulate each section's paragraphs (blank-line boundaries) into chunks near CHUNK_TARGET_BYTES.
// Fenced code blocks (``` / ~~~) are tracked so a `# shell comment` inside a fence is never
// mistaken for a heading. Purely structural — no model, no embeddings.
export function chunkSource(text: string): { chunks: SourceChunk[]; headings: Heading[] } {
  const lines = text.split("\n");
  const headings: Heading[] = [];
  const sections: { headingIndex: number | null; lines: string[] }[] = [
    { headingIndex: null, lines: [] },
  ];
  let inFence = false;
  for (const line of lines) {
    if (/^(```|~~~)/.test(line.trimStart())) inFence = !inFence;
    const m = inFence ? null : /^(#{1,6})\s+(\S.*)$/.exec(line);
    if (m) {
      const [, hashes = "", title = ""] = m;
      headings.push({ level: hashes.length, title: title.trim() });
      sections.push({ headingIndex: headings.length - 1, lines: [line] });
    } else {
      sections.at(-1)?.lines.push(line);
    }
  }
  // Fewer than two headings: treat the whole source as unheaded prose (no outline), chunked at
  // paragraph boundaries only.
  const effective =
    headings.length >= 2 ? sections : [{ headingIndex: null as number | null, lines }];
  const effectiveHeadings = headings.length >= 2 ? headings : [];

  const chunks: SourceChunk[] = [];
  for (const section of effective) {
    const body = section.lines.join("\n");
    let buf: string[] = [];
    let bufBytes = 0;
    const flush = () => {
      if (buf.length > 0) {
        const joined = buf.join("\n\n");
        if (joined.trim().length > 0)
          chunks.push({ text: joined, headingIndex: section.headingIndex });
        buf = [];
        bufBytes = 0;
      }
    };
    for (const raw of body.split(/\n{2,}/)) {
      // Normalize paragraph edges: the line-join above leaves stray newlines on section boundaries
      // (a heading consumes its line but not the blank line before it). Strip leading newlines and
      // trailing whitespace only — leading spaces stay, so indented code keeps its indentation.
      const paragraph = raw.replace(/^\n+/, "").trimEnd();
      if (paragraph.trim().length === 0) continue;
      const pieces =
        Buffer.byteLength(paragraph, "utf-8") > CHUNK_TARGET_BYTES
          ? sliceOversize(paragraph)
          : [paragraph];
      for (const piece of pieces) {
        const b = Buffer.byteLength(piece, "utf-8");
        if (bufBytes > 0 && bufBytes + b + 2 > CHUNK_TARGET_BYTES) flush();
        buf.push(piece);
        bufBytes += b + 2;
      }
    }
    flush();
  }
  return { chunks, headings: effectiveHeadings };
}

// Content density, the selection heuristic: the count of DISTINCT words (unicode letters/digits).
// Repetitive filler ("xxxx…", boilerplate, generated tables) scores low; prose and code that say
// many different things score high. Chunks are near-uniform in size, so no length normalization —
// and deliberately no cleverness beyond this: it must stay explainable and model-free.
function density(text: string): number {
  const words = text.toLowerCase().match(/[\p{L}\p{N}_]+/gu);
  return words ? new Set(words).size : 0;
}

// Build the bounded extract for an over-cap text source: honesty note + structural outline + the
// most content-dense chunks in original order, every gap named. Exported (pure) so tests can pin
// the bound and the honesty without touching the filesystem paths above.
export function buildSourceExtract(
  text: string,
  meta: { fileBytes: number; scannedBytes: number; budget: number },
): string {
  const { chunks, headings } = chunkSource(text);
  const scores = chunks.map((c) => density(c.text));
  const chunkBytes = chunks.map((c) => Buffer.byteLength(c.text, "utf-8"));

  // Selection: the opening chunk is always in (titles/intro anchor everything after), then greedy
  // by density until the budget is spent. The byte accounting here is an estimate (markers, note
  // and outline sizes shift with the selection); the assemble-and-trim loop below is what actually
  // guarantees the bound.
  const selected = new Set<number>();
  if (chunks.length > 0) selected.add(0);
  // Reserve headroom for the note, the capped outline, and elision markers before spending on
  // chunks. Generous on purpose — leftover headroom just means a slightly smaller extract, while
  // an optimistic reserve means trim-loop churn.
  const overhead =
    768 + Math.min(headings.length, OUTLINE_MAX_ENTRIES + 1) * (OUTLINE_TITLE_MAX_CHARS + 16);
  const chunkBudget = meta.budget - overhead;
  let used = chunkBytes[0] ?? 0;
  const byDensity = chunks
    .map((_, i) => i)
    .slice(1)
    .sort((a, b) => (scores[b] ?? 0) - (scores[a] ?? 0) || a - b);
  for (const i of byDensity) {
    const cost = (chunkBytes[i] ?? 0) + 48; // 48 ≈ one elision marker this pick may introduce
    if (used + cost > chunkBudget) continue; // keep scanning — a smaller dense chunk may still fit
    selected.add(i);
    used += cost;
  }

  const assemble = (): string => {
    const included = [...selected].sort((a, b) => a - b);
    const includedHeadings = new Set(
      included.flatMap((i) => {
        const h = chunks[i]?.headingIndex;
        return h === null || h === undefined ? [] : [h];
      }),
    );
    const parts: string[] = [];
    // The honesty note: what this is, how it was built, and — critically — that elided material is
    // unknown, so the agent teaches from what IS here instead of guessing at what isn't.
    const scanNote =
      meta.scannedBytes < meta.fileBytes
        ? ` Only the first ${fmtBytes(meta.scannedBytes)} of the file was scanned; nothing past that point was read or outlined.`
        : "";
    parts.push(
      `[EXTRACT — the source (${fmtBytes(meta.fileBytes)}) exceeds the ${fmtBytes(meta.budget)} inline budget. ` +
        `Below: ${headings.length > 0 ? "a structural outline, then " : ""}the ${included.length} most content-dense chunks of ${chunks.length} (opening included), in original order. ` +
        `Every gap is marked […elided…]; treat elided material as unknown, not absent.${scanNote}]`,
    );
    if (headings.length > 0) {
      const entries = headings.slice(0, OUTLINE_MAX_ENTRIES).map((h, idx) => {
        const mark = includedHeadings.has(idx) ? "✓" : "·";
        const title =
          h.title.length > OUTLINE_TITLE_MAX_CHARS
            ? `${h.title.slice(0, OUTLINE_TITLE_MAX_CHARS - 1)}…`
            : h.title;
        return `${mark} ${"  ".repeat(h.level - 1)}${title}`;
      });
      if (headings.length > OUTLINE_MAX_ENTRIES)
        entries.push(`…and ${headings.length - OUTLINE_MAX_ENTRIES} more sections`);
      parts.push(
        `Outline of the full source (✓ = at least partly included below, · = elided):\n${entries.join("\n")}`,
      );
    }
    const elisionMarker = (from: number, to: number, tail: boolean): string => {
      let bytes = 0;
      for (let i = from; i <= to; i++) bytes += chunkBytes[i] ?? 0;
      const n = to - from + 1;
      return `[…elided: ${n} chunk${n === 1 ? "" : "s"}, ~${fmtBytes(bytes)}${tail ? ", to the end of what was scanned" : ""}]`;
    };
    let prev = -1;
    for (const i of included) {
      if (i > prev + 1) parts.push(elisionMarker(prev + 1, i - 1, false));
      parts.push(chunks[i]?.text ?? "");
      prev = i;
    }
    if (prev < chunks.length - 1) parts.push(elisionMarker(prev + 1, chunks.length - 1, true));
    return parts.join("\n\n");
  };

  // The real bound: rebuild while over budget, shedding the lowest-density selected chunk (never
  // the opening) each pass. The estimate above lands close, so this loop runs 0–2 times in
  // practice; it exists so the cap is a guarantee, not a hope.
  let out = assemble();
  while (Buffer.byteLength(out, "utf-8") > meta.budget && selected.size > 1) {
    let worst = -1;
    for (const i of selected) {
      if (i === 0) continue;
      if (worst === -1 || (scores[i] ?? 0) < (scores[worst] ?? 0)) worst = i;
    }
    selected.delete(worst);
    out = assemble();
  }
  // Last-resort bound keeper: unreachable at SOURCE_CAP_BYTES (note + capped outline + one chunk
  // cannot exceed 50 KB) but a caller-supplied tiny budget must still hold. Byte-truncate with the
  // honest marker — never a silent overrun.
  if (Buffer.byteLength(out, "utf-8") > meta.budget) {
    const keep = Math.max(0, meta.budget - Buffer.byteLength(TRUNCATION_MARKER, "utf-8"));
    out = Buffer.from(out, "utf-8").subarray(0, keep).toString("utf-8") + TRUNCATION_MARKER;
  }
  return out;
}

// Read <arg> as source material, or null if it is not an existing readable regular file (so a bare
// topic like "Rust ownership" stays a topic — and a directory, a missing path, or an unreadable
// file all fall through to the topic path). A file at or under the cap is inlined whole (the
// original MVP path, byte-identical). An over-cap TEXT file becomes a bounded extract (see
// buildSourceExtract) instead of being cut at the cap; an over-cap BINARY file keeps the old
// honest truncation (chunking bytes is meaningless). Never throws — any fs error returns null.
export function readSource(
  arg: string,
): { label: string; filename: string; content: string; path: string } | null {
  try {
    if (!existsSync(arg)) return null;
    const st = statSync(arg);
    if (!st.isFile()) return null;
    let content: string;
    if (st.size <= SOURCE_CAP_BYTES) {
      // The small-file MVP path, unchanged byte for byte: the whole file IS the material.
      content = readFileSync(arg).toString("utf-8");
    } else {
      const bytes = readCapped(arg, st.size, SCAN_CAP_BYTES);
      content = looksBinary(bytes)
        ? bytes.subarray(0, SOURCE_CAP_BYTES).toString("utf-8") + TRUNCATION_MARKER
        : buildSourceExtract(bytes.toString("utf-8"), {
            fileBytes: st.size,
            scannedBytes: bytes.length,
            budget: SOURCE_CAP_BYTES,
          });
    }
    const filename = basename(arg);
    // The absolute path is the persisted-trust key (ADR-0027 slice 3, per-source-path): always-trust
    // is keyed off the resolved absolute path so the same file vouched-for once is recognized next
    // session regardless of the cwd the learner ran `tuitor learn` from.
    return { label: labelFromFilename(filename), filename, content, path: resolve(arg) };
  } catch {
    return null;
  }
}

// The pure learn decision: given the raw CLI argument, decide the Track label, what the TRANSCRIPT shows
// (`display`), and what the AGENT receives (`agentSeed`), and whether this is an ingestion. These two are
// deliberately separate: TUItor NEVER rewrites the learner's words into the teaching instruction and then
// shows that as a "you said" line. The teaching arc — propose+ratify a syllabus before the first activity,
// sized to the topic — is the agent's job, driven by the system prompt (prompt.ts) + the teach posture on
// the Digest and enforced by the server-side encode-before-test gate, not smuggled into the seed.
// runLearn calls this and then does the I/O (restriction + learn + live session); keeping it pure lets the
// tests pin the behavior without a socket or renderer.
export function buildLearnPlan(arg: string): {
  label: string;
  display: string;
  agentSeed: string;
  ingested: boolean;
  filename?: string;
  path?: string;
} {
  const src = readSource(arg);
  // A bare topic: the learner's literal words are BOTH what the transcript shows and what the agent gets.
  if (!src) return { label: arg, display: arg, agentSeed: arg, ingested: false };
  // Teaching FROM a file: the transcript shows a clean label (NEVER the inlined file body), while the agent
  // receives the material as context to teach from.
  return {
    label: src.label,
    display: `Learn from ${src.filename}`,
    agentSeed: `Teach me from this material (${src.filename}):\n\n${src.content}`,
    ingested: true,
    filename: src.filename,
    // The absolute path, the persisted-trust key (ADR-0027 slice 3): runLearn skips restriction when
    // this path is on the always-trust list, and `--trust` / "always trust" record it under this key.
    path: src.path,
  };
}
