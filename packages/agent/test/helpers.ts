import type { Dispatch } from "@tuitor/daemon";
import { type Digest, type DispatchRequest, PROTOCOL_VERSION } from "@tuitor/schemas";
import type { AgentMove, Script } from "../src/index";
import { ScriptedAgent } from "../src/index";

// Shared, readable, deterministic fixtures and the in-process recorder for the scripted-agent
// integration suite. The recorder drives one Dispatch directly — the renderer side and the scripted
// agent side both as plain calls over the same Dispatch, in a fixed order under an injected clock —
// so the resulting Journal is byte-stable and checked in (gen-scripted-fixture regenerates it; CI
// diffs it). The separate integration.test.ts exercises the SAME arc over real OS processes; this
// recorder is the determinism source the fixture and verification mode depend on (cross-process
// interleaving is not byte-stable, single-process is).

export const SESSION = "scr-sess";
export const TRACK = "track:binary-search";

const PLAN = [
  { id: "halving", label: "rule out half" },
  { id: "invariant", label: "target stays in range" },
  { id: "bounds", label: "lo and hi updates" },
  { id: "complexity", label: "why log n" },
];

const free = (concept: string) => ({
  concept,
  targetLevel: 1,
  form: "recall",
  kind: "free",
  text: `What do you know about ${concept}?`,
  modelAnswer: "a",
});

// The scripted lesson start, as fixture data. The agent is woken three times and answers each wake
// with one tutor turn: (1) the learner's first message → the plan and the first placement question;
// (2) their "just tell me" → a stale turn number first, which the daemon refuses, then the right turn,
// a multiple-choice question; (3) their pick, graded by the daemon → the third placement question.
export const SCRIPT: Script = [
  {
    match: { textIncludes: ["binary search"] },
    moves: [dispatch("tutorTurn", { turn: 1, plan: PLAN, question: free("halving") })],
  },
  {
    match: { textIncludes: ["just tell me"] },
    moves: [
      dispatch("tutorTurn", { turn: 1, question: free("invariant") }),
      dispatch("tutorTurn", {
        turn: 2,
        question: { ...free("invariant"), kind: "mcq", options: ["a", "b", "c"], answerIndex: 0 },
      }),
    ],
  },
  {
    match: { textIncludes: ["A"] },
    moves: [dispatch("tutorTurn", { turn: 3, question: free("bounds") })],
  },
];

function dispatch(method: string, params: Record<string, unknown>): AgentMove {
  return { kind: "dispatch", call: { method, params } };
}

function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  caller: DispatchRequest["caller"],
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session: SESSION },
  };
}

// Drive the scripted arc through one Dispatch in a fixed order. The renderer side (setup, the
// learner's answers) and the agent side (the ScriptedAgent's moves, applied in order) are both plain
// Dispatch calls here, so the Journal records a single deterministic interleaving — the byte-stable
// fixture. The clock advances by a fixed step per call.
export function recordScriptedSession(d: Dispatch, agent = new ScriptedAgent(SCRIPT)): void {
  let t = 1_000_000;
  const next = () => (t += 1000);
  let rn = 0;
  let an = 0;

  // Capture the pushed Digests so we can feed each one to the scripted agent in turn. The sink is
  // registered exactly as the socket front does on a Subscribe frame.
  const pushed: Digest[] = [];
  d.subscribe(SESSION, (digest) => pushed.push(digest));

  const renderer = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${SESSION}-r${rn++}`, "renderer"));
  // One learner action and the scripted agent's turn on the wake it pushed.
  const answer = (params: unknown) => {
    renderer("answer", params);
    const digest = pushed.shift();
    if (!digest) throw new Error("expected a Digest to be pushed, none was");
    for (const move of agent.receive(digest)) {
      d.handle(req(move.call.method, move.call.params, next(), `${SESSION}-a${an++}`, "agent"));
    }
  };

  renderer("learnTrack", { track: TRACK, topic: "Binary search", session: SESSION });
  answer({ kind: "text", text: "teach me binary search" });
  answer({ kind: "tellMe" });
  answer({ kind: "text", text: "A" });
  renderer("closeSession", { session: SESSION });
}
