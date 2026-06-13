import { type JudgeRequest, JudgeVerdict as JudgeVerdictSchema } from "@tuitor/schemas";

type JudgeVerdict = ReturnType<typeof JudgeVerdictSchema.parse>;

// The judge seam (plans/06 §5; prerequisites §3): how the tuitor-judge process turns one
// JudgeRequest into a raw verdict. Two adapters from day one, exactly like the AgentPort — a model
// adapter (Anthropic via @anthropic-ai/sdk) and a deterministic scripted adapter (the zero-token
// test driver). The port returns the model's RAW text/JSON, never a validated JudgeVerdict: the
// judge loop owns parsing + the one retry, so a model that returns malformed JSON is handled in one
// place and a parse failure becomes a below-confidence defer (never a thrown turn).
export interface JudgePort {
  // Grade one explain-back against its rubric. Returns the raw model output (a JSON string, or the
  // already-shaped object a scripted adapter hands back). The loop parses and validates it.
  judge(request: JudgeRequest): Promise<unknown>;
}

// The fixed rubric prompt (prerequisites §3: "the FIXED rubric prompt"). One deterministic template
// — the criteria, the learner's response, and the exact JSON shape demanded back. Pure: no clock, no
// randomness, so the same request yields the same prompt every time (the scripted adapter and any
// recorded judge run are byte-stable). The model is told to set `confidence` honestly because the
// daemon defers to the learner below the rubric floor — a load-bearing instruction, not decoration.
export function buildJudgePrompt(request: JudgeRequest): string {
  const criteria = request.rubric.criteria
    .map((c, i) => `${i + 1}. [${c.id}] ${c.description}`)
    .join("\n");
  return [
    "You are grading a learner's free-text explanation against a fixed rubric.",
    "",
    `Prompt the learner answered:\n${request.prompt}`,
    "",
    `Rubric criteria (all must be met for a solid explanation):\n${criteria}`,
    "",
    `Learner's explanation:\n${request.response}`,
    "",
    "Decide one verdict: solid (meets every criterion), gaps (mostly right, some criteria",
    "unmet), or wrong (fundamentally mistaken). List any misconception tags you observe.",
    "Set confidence to your honest certainty in [0,1] — if you are unsure, set it LOW: a low",
    "confidence hands the grade to the learner instead of risking a wrong schedule.",
    "",
    "Reply with ONLY a JSON object of this exact shape, no prose:",
    '{"verdict":"solid|gaps|wrong","misconceptions":["tag"],"confidence":0.0,"rationale":"..."}',
  ].join("\n");
}

// Parse and validate one raw judge output into a JudgeVerdict, or null if it is not valid JSON / not
// a valid verdict (the loop retries once, then submits a synthetic below-confidence defer). Accepts
// either a JSON string (the model path) or an already-shaped object (the scripted path). A model that
// wraps its JSON in prose is tolerated by extracting the first {...} block — best-effort, then the
// strict Zod parse is the real gate.
export function parseVerdict(raw: unknown): JudgeVerdict | null {
  let candidate: unknown = raw;
  if (typeof raw === "string") {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end < start) return null;
    try {
      candidate = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  const parsed = JudgeVerdictSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export type { JudgeVerdict };
