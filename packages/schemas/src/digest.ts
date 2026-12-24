import { z } from "zod";

// The Digest: what wakes the agent. The learner acted (a message in an `ask` sitting, an answer or
// "just tell me" in a lesson), and the daemon pushes the session's agent one Digest carrying the
// learner's words. The agent reads everything else from the record (trackState).

export const DIGEST_VERSION = 2;

// Session posture: the learner's intent for this sitting, stored on the Session at open. `answer` is
// `tuitor ask`: a plain question-and-answer chat, nothing recorded. `teach` is `tuitor learn`: the
// Socratic loop. A session opened without one is `teach`.
export const SessionPosture = z.enum(["answer", "teach"]);
export type SessionPosture = z.infer<typeof SessionPosture>;

export const Digest = z.object({
  version: z.literal(DIGEST_VERSION),
  session: z.string(),
  text: z.string(),
  // "side" wakes the agent for a non-destructive clarification without closing the open question.
  mode: z.enum(["turn", "side"]).optional(),
  // Current unsaved editor draft when the learner asks a side clarification during a code question.
  draft: z.string().optional(),
});
export type Digest = z.infer<typeof Digest>;
