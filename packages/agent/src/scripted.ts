import type { Digest, WakeReason } from "@tuitor/schemas";
import type { AgentMove, AgentPort, EmitTurnMove } from "./port";

// The deterministic scripted adapter (ADR-0002, ADR-0017): the second AgentPort from day one,
// and the token-free driver for the whole integration suite. A script is fixture data — an
// ordered list of steps, each an (expected-Digest pattern -> moves to emit). On each wake the
// adapter takes the next step in order, asserts the Digest matches its pattern, and emits the
// step's moves through the shared wake loop's emit, exactly as the pi adapter emits the model's
// tool calls — so the deterministic adapter exercises the SAME loop production runs (ADR-0017),
// not a parallel one. The scripted adapter is a *test fixture*, not a tutor: a mismatch or an
// exhausted script is a loud failure (a thrown ScriptError), never a silent skip or an empty
// turn — a silent skip would let a broken flow pass CI green, which is exactly what this driver
// exists to prevent.

// A declarative matcher over a Digest — readable fixture data, not a closure. A field left out
// is a wildcard. `summaryIncludes` requires every listed substring to appear across the
// Digest's summary lines (the order-independent, human-readable assertion a flow cares about).
export type DigestPattern = {
  reason?: WakeReason;
  session?: string;
  summaryIncludes?: string[];
};

// One scripted step: when the next Digest matches `match`, emit `moves` in order.
export type ScriptStep = {
  match: DigestPattern;
  moves: AgentMove[];
};

export type Script = ScriptStep[];

// A loud scripted-adapter failure. Distinct from a Refusal (a correct, structured Registrar
// return) and from a Dispatch error: this means the *script itself* did not line up with what
// the session actually did, which is a test-authoring or regression failure that must surface.
export class ScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptError";
  }
}

function matches(pattern: DigestPattern, digest: Digest): boolean {
  if (pattern.reason !== undefined && pattern.reason !== digest.reason) return false;
  if (pattern.session !== undefined && pattern.session !== digest.session) return false;
  if (pattern.summaryIncludes) {
    const hay = digest.summaries.join("\n");
    if (!pattern.summaryIncludes.every((needle) => hay.includes(needle))) return false;
  }
  return true;
}

function describe(digest: Digest): string {
  return `reason=${digest.reason} session=${digest.session} summaries=${JSON.stringify(digest.summaries)}`;
}

export class ScriptedAgent implements AgentPort {
  private cursor = 0;

  constructor(private readonly script: Script) {}

  // The AgentPort seam: wake on a Digest, take the next step's moves (receive asserts the match
  // and advances the cursor, failing loud on divergence), and emit each through the shared wake
  // loop's emit with the wake's `nowMs` — the SAME path the pi adapter's tool calls travel. The
  // turn resolves once the step's moves are emitted; the wake loop awaits it before the next
  // Digest. A ScriptError from receive propagates out of the turn (the loud failure must surface).
  async turn(digest: Digest, emit: EmitTurnMove, nowMs: number): Promise<void> {
    for (const move of this.receive(digest)) {
      await emit(move, nowMs);
    }
  }

  // Wake on a Digest, consume the next step, assert it matches, return its moves. A Digest
  // arriving after the script is exhausted, or one that fails the next step's pattern, throws
  // ScriptError — the driver fails loudly rather than skipping. The cursor only advances on a
  // matched step, so the error names exactly which step diverged. Kept as a synchronous read
  // alongside `turn` so the byte-stable fixture recorders (helpers.ts) and the adapter's own
  // unit tests drive the moves directly through one Dispatch, without a socket or wake loop.
  receive(digest: Digest): AgentMove[] {
    if (this.cursor >= this.script.length) {
      throw new ScriptError(
        `script exhausted: ${this.script.length} step(s) consumed, but a further Digest arrived (${describe(digest)})`,
      );
    }
    const step = this.script[this.cursor];
    if (step === undefined) {
      throw new ScriptError(`script step ${this.cursor} is missing`);
    }
    if (!matches(step.match, digest)) {
      throw new ScriptError(
        `Digest matched no script step: step ${this.cursor} expected ${JSON.stringify(step.match)}, got ${describe(digest)}`,
      );
    }
    this.cursor += 1;
    return step.moves;
  }

  // How many steps remain unconsumed — lets a flow assert the script was fully driven (zero
  // left), separating "the session ended early" from "the script over-specified".
  remaining(): number {
    return Math.max(0, this.script.length - this.cursor);
  }
}
