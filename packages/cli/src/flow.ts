import type { DispatchResponse, SessionPosture } from "@tuitor/schemas";

// The learn/ask orchestration. `tuitor learn "<topic>"` and `tuitor ask` create or reopen a Track
// and open this sitting's Session. The flow is written over a small request seam so it is driven
// in-process in tests exactly as it runs over the socket in production, with no terminal and no
// tokens. All pedagogy lives in the daemon — this module only sequences Dispatch calls. The clock and
// id minting are injected so a recorded learn replays byte-stably (ADR-0010).

// What the flow needs to talk to Dispatch: send a request envelope, get a response. The socket
// client and an in-process Dispatch both satisfy this; the flow never touches wire framing.
export interface Caller {
  send(method: string, params: Record<string, unknown>, nowMs: number): Promise<DispatchResponse>;
}

// Deterministic seams the flow needs: the clock (ADR-0010) and the id minters. Ids must be
// unique and stable for the Journal; injecting them keeps a recorded session reproducible.
export type FlowDeps = {
  clock: () => number;
  trackId: (topic: string) => string;
  sessionId: () => string;
};

// A Track id from a topic: a lowercase slug, so `tuitor learn "Rust Ownership"` twice reopens the
// same Track (learn creates-or-reopens). Non-alphanumeric runs collapse to one dash.
//
// The id is the Track's stable IDENTITY, so it must be the TOPIC, not the request prose around it. A
// bare `tuitor learn` arg is raw learner prose ("teach me about quicksort, please"); slugging that
// verbatim bakes the imperative framing (and any of its typos) into the permanent id. The tutor's
// label is not available at mint time (the Track id is minted before the agent runs), so we SANITIZE
// the prose to the topic instead: strip a leading request-verb phrase and bound the word count so a
// run-on sentence never becomes the identity. Idempotent on an already-clean topic ("Rust Ownership"
// → "rust-ownership" unchanged), so the create-or-reopen contract is preserved.
//
// The leading request frame to strip: an optional politeness/"can you" preamble, an imperative verb
// ("teach me about …") OR a question phrase ("what is …", "how does …"), and a trailing article. What
// remains is the topic. Conservative by design — it only eats a recognized opener, so a bare topic
// ("Rust Ownership", "the roman empire") is untouched. Case-insensitive so titleTrack can run it on
// case-preserved prose.
const TRACK_VERB =
  "teach|learn|explain|show|tell|help|describe|cover|animate|draw|visualize|visualise|simulate|demonstrate|make|build|create";
const TRACK_QUESTION =
  "what\\s+is|what\\s+are|how\\s+to|how\\s+does|how\\s+do|why\\s+(?:is|are|does|do)";
const TRACK_ARTICLE = "(?:a|an|the)\\s+";
const TRACK_FILLER = new RegExp(
  `^(?:please\\s+)?(?:can\\s+you\\s+|could\\s+you\\s+)?` +
    `(?:(?:${TRACK_VERB})\\s+(?:me\\s+)?(?:about\\s+|how\\s+(?:to\\s+|does\\s+|do\\s+)?)?` +
    `|(?:${TRACK_QUESTION})\\s+)` +
    `(?:${TRACK_ARTICLE})?`,
  "i",
);
// A run-on prompt is bounded, then dangling function words are trimmed off the cut edge so neither the
// id nor the title ends on "…of"/"…from" — the bound is about identity, not about keeping a full clause.
const TRACK_SLUG_MAX_WORDS = 8;
const TRACK_TRAILING_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "of",
  "to",
  "from",
  "and",
  "or",
  "in",
  "on",
  "for",
  "with",
]);
// The shared sanitation pipeline: prose → the topic's words, with every run of characters outside
// `keep` as a word break. slugTrack joins them with dashes (the Track's identity), normalizeTopic with
// spaces (the near-duplicate comparison key), and titleTrack keeps case and apostrophes (the display
// title) — one pipeline, three spellings, so a steered `learn` and the stored title never disagree.
function topicWords(prose: string, keep: RegExp): string[] {
  const words = prose
    .replace(TRACK_FILLER, "")
    .replace(keep, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, TRACK_SLUG_MAX_WORDS);
  while (
    words.length > 1 &&
    TRACK_TRAILING_STOPWORDS.has((words[words.length - 1] ?? "").toLowerCase())
  ) {
    words.pop();
  }
  return words;
}
export function slugTrack(topic: string): string {
  const sanitized = topicWords(topic.toLowerCase(), /[^a-z0-9]+/g).join("-");
  return `track:${sanitized || "untitled"}`;
}

// The comparison key for near-duplicate steering: the sanitized topic words, space-joined. Two prompts
// that normalize equal are the same topic in different clothes ("teach me binary search" / "BINARY
// SEARCH" → "binary search").
export function normalizeTopic(prose: string): string {
  return topicWords(prose.toLowerCase(), /[^a-z0-9]+/g).join(" ");
}

// A clean display title from raw learner prose — mechanical (no model call on the create path), so a
// Track born from "TEACH ME BINARY SEARCH" is titled "Binary search", not the raw prompt. Same strip as
// slugTrack but case-preserving, so "Rust Ownership" stays "Rust Ownership" and "TCP handshake" keeps
// its acronym:
//   1. collapse whitespace; de-shout an ALL-CAPS prompt (casing noise, not an acronym-rich topic);
//   2. strip the leading request frame (case-insensitive);
//   3. keep letters/digits/apostrophes ("Newton's laws" survives), bound the words like the slug;
//   4. sentence-case the first character.
export function titleTrack(prose: string): string {
  const collapsed = prose.replace(/\s+/g, " ").trim();
  const deshouted = /[a-z]/.test(collapsed) ? collapsed : collapsed.toLowerCase();
  const title = topicWords(deshouted, /[^a-zA-Z0-9']+/g).join(" ");
  if (!title) return "Untitled";
  return title.charAt(0).toUpperCase() + title.slice(1);
}

// Near-duplicate steering (live dogfood: 3 Tracks of binary search — every new prompt minted a new
// Track instead of resuming the obvious existing one). Mechanical, no
// embeddings: two topics near-match when their normalized forms are EQUAL (different clothes, same
// topic), or when one contains the other's words AND every extra word is a PRESENTATION modifier
// ("binary search explained visually" steers into "binary search" — the extras {explained, visually}
// are about how to show it, not what it is). A subject-matter extra blocks the steer: "binary search
// TREES" is a different topic, and silently folding it into "binary search" would corrupt the
// knowledge model — a false steer is worse than a duplicate Track (adversarial-review finding on the
// plain-substring rule). The shorter side needs at least two words (a one-word "rust" does NOT
// swallow "rust ownership" — distinct focused Tracks on one subject). An exact match beats a
// modifier match; ties fall to the caller's list order (the home screen's newest-first list), so the
// pick is deterministic. Exported for the flow tests.
const PRESENTATION_MODIFIERS = new Set([
  "visually",
  "visual",
  "visuals",
  "animation",
  "animations",
  "animated",
  "animate",
  "diagram",
  "diagrams",
  "chart",
  "charts",
  "interactive",
  "interactively",
  "explained",
  "explanation",
  "intro",
  "introduction",
  "basics",
  "overview",
  "walkthrough",
  "guide",
  "example",
  "examples",
  "demo",
  "live",
  "style",
  "via",
  "through",
  "step",
  "steps",
]);
export function nearDuplicateTrack(
  topic: string,
  existing: { id: string; topic: string }[],
): { id: string; topic: string } | undefined {
  const norm = normalizeTopic(topic);
  if (!norm) return undefined;
  let exact: { id: string; topic: string } | undefined;
  let modifier: { id: string; topic: string } | undefined;
  const normWords = norm.split(" ");
  for (const t of existing) {
    const tn = normalizeTopic(t.topic);
    if (!tn) continue;
    if (tn === norm) {
      exact ??= t;
      continue;
    }
    const tnWords = tn.split(" ");
    const [shorter, longer] =
      tnWords.length <= normWords.length ? [tnWords, normWords] : [normWords, tnWords];
    if (shorter.length < 2) continue;
    const shorterSet = new Set(shorter);
    if (!shorter.every((w) => longer.includes(w))) continue;
    const extras = longer.filter((w) => !shorterSet.has(w));
    if (extras.length > 0 && extras.every((w) => PRESENTATION_MODIFIERS.has(w))) {
      modifier ??= t;
    }
  }
  return exact ?? modifier;
}

function okValue(res: DispatchResponse): unknown {
  // A Refusal is the teaching rules saying no (pedagogy); an internal error is a real failure
  // (a lost DB write, a bug) — distinct outcomes that must not be conflated (finding). Surface
  // each as its own thrown error so a failing call never looks like a pedagogical refusal.
  if (res.result.outcome === "refusal") {
    throw new Error(`Dispatch refused ${res.callId}: ${res.result.refusal.reason}`);
  }
  if (res.result.outcome === "error") {
    throw new Error(`Dispatch internal error ${res.callId}: ${res.result.error.message}`);
  }
  return res.result.value;
}

// `tuitor learn "<topic>"` / `tuitor ask`: create-or-reopen the Track and open this sitting's
// Session. Returns the Track/Session ids the lesson loop then attaches to, plus `steered` when the
// topic near-matched an EXISTING Track and this sitting resumed it instead of minting a fresh one —
// the CLI surfaces that honestly in the opening frame, never silently.
export async function learn(
  caller: Caller,
  topic: string,
  deps: FlowDeps,
  // The sitting's posture (G1): `tuitor ask`→"answer" (a plain chat), `tuitor learn`→"teach" (the
  // Socratic loop). Stored on the Session. Omitted ⇒ the daemon's teach default.
  posture?: SessionPosture,
  // The level the Track aims for (`--mastery` → 5). Omitted ⇒ the Track keeps its own (4 when new).
  targetLevel?: number,
): Promise<{
  track: string;
  session: string;
  reopened: boolean;
  steered?: { track: string; topic: string };
}> {
  let track = deps.trackId(topic);
  const session = deps.sessionId();
  // Near-duplicate steering: before minting a new Track, look at the ones that exist. An exact slug
  // hit is the existing create-or-reopen contract (same id, reopened:true, no steering to speak of);
  // a NEAR match — same normalized topic under a different raw prompt, or a word-boundary refinement —
  // steers this sitting into the existing Track so the home screen stops accreting variants. The list
  // is the same read the home screen paints; a failure here is a real Dispatch failure and
  // fails loud through okValue like every other call.
  const tracks = okValue(await caller.send("tracks", {}, deps.clock())) as {
    id: string;
    topic: string;
  }[];
  const match = nearDuplicateTrack(topic, tracks);
  let steered: { track: string; topic: string } | undefined;
  if (match && match.id !== track) {
    steered = { track: match.id, topic: match.topic };
    track = match.id;
  }
  // The stored topic is the Track's TITLE on the home screen, so store the mechanical clean title, not
  // the raw request prose ("TEACH ME BINARY SEARCH" reads as "Binary search").
  // Ignored on reopen — an existing Track keeps its title (learnTrack only writes on create).
  const opened = okValue(
    await caller.send(
      "learnTrack",
      {
        track,
        topic: titleTrack(topic),
        session,
        ...(posture ? { posture } : {}),
        ...(targetLevel !== undefined ? { targetLevel } : {}),
      },
      deps.clock(),
    ),
  ) as { reopened: boolean };

  return { track, session, reopened: opened.reopened, ...(steered ? { steered } : {}) };
}

// ---- `tuitor ask` (the QUICK posture, G1) — the ask-specific flow steps ----------------------
//
// The daemon requires every Session to live under a Track (openSession is keyed by track), so an
// ask structurally opens one. But the ask promise is "a quick answer that records nothing" — a lookup
// must not accrete home-screen residue. settleAsk runs AFTER
// the sitting ends and deletes the Track ONLY when all of these hold, so real learner memory is never
// touched:
//   - this ask MINTED the Track (not reopened, not steered into an existing one), AND
//   - no durable memory was born under it: zero Concepts, zero turns, AND
//   - the only Session under it is this sitting's own (defensive: can't differ on a fresh mint).
// The delete is the same forgetTrack the learner-facing `tuitor forget --yes` uses — a supported,
// counted cascade — and any refusal/error fails loud through okValue like every other flow call.
export async function settleAsk(
  caller: Caller,
  opened: { track: string; reopened: boolean; steered?: { track: string; topic: string } },
  deps: FlowDeps,
): Promise<"cleaned" | "kept"> {
  // The Track existed before the question — it is the learner's memory, never ask cleanup's to take.
  if (opened.reopened || opened.steered) return "kept";
  const counts = okValue(
    await caller.send("countTrack", { track: opened.track }, deps.clock()),
  ) as { concepts: number; turns: number; sessions: number };
  if (counts.concepts > 0 || counts.turns > 0 || counts.sessions > 1) return "kept";
  okValue(await caller.send("forgetTrack", { track: opened.track }, deps.clock()));
  return "cleaned";
}

// The ask closing line: the CONCRETE next step that converts a quick answer into a real lesson —
// a runnable command with the topic filled in, not a vague "you can learn more". Printed by the
// CLI after the sitting ends, so it survives the screen closing. Honest about state:
// a cleaned ask says nothing was saved; a kept one names the Track that persisted. The named
// `tuitor learn` reopens-or-steers, so the command is safe to run verbatim in both cases.
export function askClosingLine(
  question: string,
  settled: "cleaned" | "kept",
  steeredTopic?: string,
): string {
  const title = titleTrack(steeredTopic ?? question);
  return settled === "cleaned"
    ? `quick answer — nothing saved. Teach it properly: tuitor learn "${title}"`
    : `saved under track "${title}" — pick it up any time: tuitor learn "${title}"`;
}
