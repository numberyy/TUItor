import type { Digest, DispatchResponse } from "@tuitor/schemas";

// What a tutoring move names: a Dispatch method and its params. The agent process assembles
// the full envelope (callId, caller "agent", context) around it, so an adapter never touches
// wire framing — the same split the renderer's own DispatchCall makes on its side of Dispatch.
export type DispatchCall = { method: string; params: Record<string, unknown> };

// The AgentPort (CONTEXT: AgentPort; ADR-0002, ADR-0017): our thin seam onto the AI engine.
// The rest of the app only ever talks through this interface, defined in TUItor's vocabulary —
// a Digest wakes it, it answers by emitting tutoring moves — so the engine behind it (pi's
// coding-agent today) can be swapped without rewriting the wake loop. Two adapters sit behind
// it from day one (the promise kept honest): the pi adapter (PiAgent, pi.ts) and the
// deterministic scripted adapter (ScriptedAgent, scripted.ts), the token-free test driver for
// the whole integration suite. The SAME shared wake loop (client.ts runWakeLoop) drives both:
// it owns connect/subscribe, the per-wake clock, nextDigest, and shutdown; the port owns only
// "given this wake's Digest, emit the turn's moves." Production runs the pi port through this
// one path, so deleting AgentPort breaks the live loop, not just the fixture.
//
// A tutoring move is one Dispatch call (AgentMove === DispatchMove). pi's session branch/rewind
// (ADR-0002) are a real engine capability, but no adapter routes them through this seam in v0.1 —
// the pi turn emits only Dispatch tool calls — so the seam carries the one move actually applied.
// If branch/rewind ever earn an implementor they return through this same seam, not a phantom
// AgentMove variant every consumer has to switch over with no behaviour behind it.
//
// The contract is async and emit-as-you-go, because the honest shape of a model turn is wider
// than a synchronous "compute all moves, then apply": a pi turn is a multi-step agentic loop
// that emits each tool call to the daemon the instant the model issues it, awaits the
// DispatchResponse, and feeds it back to the model. The scripted adapter, whose moves are
// fixture data known up front, satisfies the same async seam by emitting its moves in order.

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
// (a Dispatch envelope as the agent caller) and stamps it with the wake's `nowMs`, the same
// per-wake clock both adapters share (one timestamp per wake, never per-move — see runWakeLoop).
// It returns the daemon's DispatchResponse so the port can feed a Refusal or result back to the
// model.
export type EmitTurnMove = (move: AgentMove, nowMs: number) => Promise<DispatchResponse>;

// The seam itself. `turn` is woken by a Digest and runs the whole tutoring turn, emitting its
// moves through `emit` as it goes; `nowMs` is the wake's shared timestamp (the port passes it to
// every emit, and to any transient side channel that needs the wake clock). It resolves when the
// turn is complete. A turn that emits nothing is a valid "nothing to do" turn. The wake loop
// awaits it before parking on the next Digest, so a turn is never interleaved with the next wake.
export interface AgentPort {
  turn(digest: Digest, emit: EmitTurnMove, nowMs: number): Promise<void>;
}
