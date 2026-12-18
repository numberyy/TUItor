import type { Digest, DispatchResponse } from "@tuitor/schemas";

// What a tutoring move names: a Dispatch method and its params. The agent process assembles
// the full envelope (callId, caller "agent", context) around it, so an adapter never touches
// wire framing — the same split the renderer's own DispatchCall makes on its side of Dispatch.
export type DispatchCall = { method: string; params: Record<string, unknown> };

// The AgentPort (CONTEXT: AgentPort; ADR-0002, ADR-0017): our thin seam onto the AI engine.
// The rest of the app only ever talks through this interface, defined in TUItor's vocabulary —
// a Digest wakes it, it answers by emitting tutoring moves — so the engine behind it can be
// swapped without rewriting the wake loop. Two adapters sit behind it: the model adapter
// (TutorAgent, tutor.ts) and the deterministic scripted adapter (ScriptedAgent, scripted.ts), the
// token-free test driver for the integration suite. The SAME shared wake loop (client.ts
// runWakeLoop) drives both: it owns connect/subscribe, nextDigest, and shutdown; the port owns
// only "given this wake, emit the turn's moves."
//
// A tutoring move is one Dispatch call (AgentMove === DispatchMove). The contract is async and
// emit-as-you-go: a port emits each move, awaits the DispatchResponse, and may act on it (the
// model adapter hands a Refusal's reason back to the model).

// One Dispatch call a tutoring turn emits. It carries the method and params only — the agent
// process assembles the full envelope (callId, caller "agent", context) around it, exactly as
// the renderer's DispatchCall does, so an adapter never touches wire framing.
export type DispatchMove = {
  kind: "dispatch";
  call: DispatchCall;
};

// One move in a tutoring turn. Today every move is a Dispatch call; the `kind` tag stays so a
// future seam-level move (branch/rewind, when an engine implements them) widens the union here
// rather than reworking every emit site.
export type AgentMove = DispatchMove;

// How a port emits one move during its turn: the wake loop binds this to the live connection
// (a Dispatch envelope as the agent caller), stamped with the `nowMs` the port gives it. It
// returns the daemon's DispatchResponse so the port can act on a Refusal or a result.
export type EmitTurnMove = (move: AgentMove, nowMs: number) => Promise<DispatchResponse>;

// The seam itself. `turn` is woken by a Digest and runs the whole tutoring turn, emitting its
// moves through `emit` as it goes; `nowMs` is the wake loop's step clock (the scripted adapter
// stamps its moves with it; the model adapter uses wall time). It resolves when the turn is
// complete. A turn that emits nothing is a valid "nothing to do" turn. The wake loop awaits it
// before parking on the next Digest, so a turn is never interleaved with the next wake.
// `start`, when present, runs once after connect, before the first Digest: a port that reads its
// work from the record (the model adapter: is a turn owed?) checks it there, so a fresh lesson or a
// restarted agent needs no wake to begin.
export interface AgentPort {
  start?(emit: EmitTurnMove, nowMs: number): Promise<void>;
  turn(digest: Digest, emit: EmitTurnMove, nowMs: number): Promise<void>;
}
