import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";

// Source ingestion (ADR-0023): when `tuitor learn <arg>` resolves to a readable local file, the
// CLI teaches FROM that file instead of treating <arg> as a bare topic — and ingesting it restricts
// the session (origin "ingestion"), capping the trust ladder at T2 (ADR-0027). This module is the
// thin I/O boundary plus the one pure decision (buildLearnPlan), so the testable logic needs no
// socket or renderer; runLearn does only the restriction + learn + live-session wiring around it.

// The size cap on inlined material: it rides one prompt seed (the material is in the conversation,
// not the frozen prefix), so it stays small. Bytes, not characters — a binary file is rejected by
// being too large or returns its bytes truncated honestly, never silently swallowed.
export const SOURCE_CAP_BYTES = 50_000;

// Marker appended when a file exceeds the cap: truncating silently is dishonest (the agent would
// teach from a half-file as if it were whole), so we read the first SOURCE_CAP_BYTES and tell it
// the material was cut.
const TRUNCATION_MARKER = "\n\n[…truncated]";

// A human label from a filename: drop the extension, turn -/_ runs into spaces. "rust-notes.md"
// -> "rust notes". The Track opens on this (its slug/topic is the human label, NOT the file path).
function labelFromFilename(filename: string): string {
  const stem = filename.slice(0, filename.length - extname(filename).length) || filename;
  // Fall back to the full filename when the stem collapses to empty (e.g. "___.md"), so the Track is
  // never opened on an empty label (which would slug to "untitled").
  return stem.replace(/[-_]+/g, " ").trim() || filename;
}

// Read <arg> as source material, or null if it is not an existing readable regular file (so a bare
// topic like "Rust ownership" stays a topic — and a directory, a missing path, or an unreadable
// file all fall through to the topic path). Oversize/binary files are handled gracefully: we read
// up to the cap and append a truncation marker rather than failing or lying about completeness.
// Never throws — any fs error returns null.
export function readSource(
  arg: string,
): { label: string; filename: string; content: string; path: string } | null {
  try {
    if (!existsSync(arg) || !statSync(arg).isFile()) return null;
    const bytes = readFileSync(arg);
    const truncated = bytes.length > SOURCE_CAP_BYTES;
    const text = bytes.subarray(0, SOURCE_CAP_BYTES).toString("utf-8");
    const content = truncated ? text + TRUNCATION_MARKER : text;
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
