import type { JudgeRequest } from "@tuitor/schemas";
import type { JudgePort } from "./judge-port";

// The deterministic scripted judge (prerequisites §3: "a deterministic ScriptedJudge is the
// zero-token test driver") — the second JudgePort from day one, mirroring ScriptedAgent. A script
// is fixture data: an ordered list of raw outputs, returned one per judge() call in order. The raw
// output is whatever the judge loop will parse — a valid verdict object, a malformed object (to
// exercise the retry→defer path), or a non-JSON string. Unlike the scripted AGENT (which throws on a
// surprise Digest), the scripted judge has no Digest to match against; it simply replays its
// outputs. Exhausting it is a loud failure — a judge asked to grade more than the script covers is a
// test-authoring error that must surface, never a silent empty verdict.
export class ScriptedJudgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptedJudgeError";
  }
}

// One scripted output. `raw` is returned verbatim from judge() — the loop parses it. A function form
// lets a fixture key its output off the actual request (e.g. verdict by item id) deterministically.
export type ScriptedJudgeOutput = unknown | ((request: JudgeRequest) => unknown);

export class ScriptedJudge implements JudgePort {
  private cursor = 0;

  constructor(private readonly outputs: ScriptedJudgeOutput[]) {}

  judge(request: JudgeRequest): Promise<unknown> {
    if (this.cursor >= this.outputs.length) {
      throw new ScriptedJudgeError(
        `scripted judge exhausted: ${this.outputs.length} output(s) consumed, but item ${request.item.id} was sent for grading`,
      );
    }
    const out = this.outputs[this.cursor];
    this.cursor += 1;
    return Promise.resolve(
      typeof out === "function" ? (out as (r: JudgeRequest) => unknown)(request) : out,
    );
  }

  // How many outputs remain unconsumed — lets a flow assert the script was fully driven.
  remaining(): number {
    return Math.max(0, this.outputs.length - this.cursor);
  }
}
