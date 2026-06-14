import { isLargePaste, PASTE_HEURISTIC_CHARS, type RestrictionCause } from "@tuitor/schemas";
import type { DispatchClient } from "./client";

// Paste-restriction UX (roadmap 01 trust plumbing; ADR-0027): the renderer's accident-prevention
// guard. A single large input chunk is a candidate paste of an untrusted source; the learner is
// asked "treat as untrusted? [y/N]", and only a "yes" restricts the session — through Dispatch,
// the one front door, never a local flag. v0.1's only restriction source is paste (ingestion is v0.4).
//
// This is a heuristic, not a security boundary (honesty note, ADR-0006): a paste under the
// threshold slips through, and a "no" leaves the session Trusted. The real boundary is the
// learner's review of what they pasted. The threshold and the predicate live in @tuitor/schemas
// so the renderer reads one constant; the prompt and the Dispatch call live here.
//
// The confirm step is injected so the flow is unit-tested with no terminal: a test passes a
// synchronous yes/no; the live renderer passes a one-key overlay confirm. Declining never calls
// Dispatch — the Trusted path must stay byte-clean (no journaled restriction), which a test pins.

export type Confirm = (prompt: string) => Promise<boolean>;

const PROMPT = "treat as untrusted? [y/N]";

// Guard one input chunk. If it trips the large-paste heuristic, ask `confirm`; on yes, restrict the
// session through Dispatch with a `paste` cause and return true. On a sub-threshold chunk or a
// declined prompt, return false and make no Dispatch call. The boundary is inclusive: a chunk of
// exactly the threshold length prompts (the schema predicate decides; pinned by a test).
export async function guardPaste(
  client: DispatchClient,
  text: string,
  confirm: Confirm,
  boundary = PASTE_HEURISTIC_CHARS,
): Promise<boolean> {
  if (!isLargePaste(text, boundary)) return false;
  if (!(await confirm(PROMPT))) return false;
  const cause: RestrictionCause = {
    origin: "paste",
    detail: `learner confirmed a ${text.length}-char paste as untrusted`,
  };
  // restrictSession carries the session in its params; the client fills it from its own session, so
  // the renderer never names which session it is in (the same split every other call makes).
  await client.call({ method: "restrictSession", params: { session: undefined, cause } });
  return true;
}

// Bracketed-paste accumulator. A single paste can arrive split across several data events
// (bracketed-paste reality), so measuring each fragment alone would let an over-threshold paste
// delivered in sub-threshold chunks slip past the heuristic. The guard buffers every fragment of
// one paste and only runs `guardPaste` once, on the whole, at `flush`. `begin` resets the buffer
// (the bracketed-paste start marker); `append` accumulates a fragment; `flush` (the end marker)
// measures the assembled paste and clears the buffer. Wired into the Shell's paste handler; unit-
// tested with no terminal by driving begin/append/flush directly.
export class PasteGuard {
  private buffer = "";
  private active = false;

  constructor(
    private readonly client: DispatchClient,
    private readonly confirm: Confirm,
    private readonly boundary = PASTE_HEURISTIC_CHARS,
  ) {}

  begin(): void {
    this.buffer = "";
    this.active = true;
  }

  append(fragment: string): void {
    // A fragment without a preceding begin is still a paste fragment (a chunk-split paste whose
    // start marker landed in an earlier read): start accumulating rather than dropping it.
    if (!this.active) this.begin();
    this.buffer += fragment;
  }

  // Measure the whole accumulated paste and guard it once. Returns whether the session was restricted.
  async flush(): Promise<boolean> {
    const text = this.buffer;
    this.buffer = "";
    this.active = false;
    if (text.length === 0) return false;
    return guardPaste(this.client, text, this.confirm, this.boundary);
  }
}

export { PASTE_HEURISTIC_CHARS, PROMPT as PASTE_PROMPT };
