import type { Digest } from "@tuitor/schemas";

// What a tutoring move names: a Dispatch method and its params. The agent process assembles
// the full envelope (callId, caller "agent", context) around it, so an adapter never touches
// wire framing — the same split the renderer's own DispatchCall makes on its side of Dispatch.
export type DispatchCall = { method: string; params: Record<string, unknown> };

// The AgentPort (CONTEXT: AgentPort; ADR-0002, ADR-0017): our thin seam onto the AI engine.
// The rest of the app only ever talks through this interface, defined in TUItor's vocabulary —
// Digests in, Dispatch calls out — so the engine behind it (pi's coding-agent today) can be
// swapped without rewriting anything. Two adapters exist from day one (the promise kept
// honest): the pi adapter (step 9) and the deterministic scripted adapter in this package,
// which is the token-free test driver for the whole integration suite.
//
// The port is woken by a Digest and answers with a turn: an ordered list of tutoring moves.
// Most moves are Dispatch calls (propose an Item, open an Activity, request a reveal, submit a
// graded outcome); branch and rewind are the session-tree moves pi exposes (ADR-0002), modeled
// here as first-class tutoring moves so the seam carries them without leaking pi's vocabulary.

// One Dispatch call a tutoring turn emits. It carries the method and params only — the agent
// process assembles the full envelope (callId, caller "agent", context) around it, exactly as
// the renderer's DispatchCall does, so an adapter never touches wire framing.
export type DispatchMove = {
  kind: "dispatch";
  call: DispatchCall;
};

// Branch the conversation tree: start a fresh exploration the tutor can abandon without
// polluting the main line (pi's session branches, ADR-0002). v0.1 carries the move so the seam
// is complete; the pi adapter (step 9) binds it to a real branch, the scripted adapter records
// that it was requested so a flow can assert the tutoring move happened.
export type BranchMove = {
  kind: "branch";
  label?: string;
};

// Rewind-and-summarize to an earlier point in the conversation tree (pi's rewind, ADR-0002):
// the tutor backs out of a dead end and continues from a summarized anchor. Same status as
// branch in v0.1 — modeled, carried, asserted; bound to pi in step 9.
export type RewindMove = {
  kind: "rewind";
  to: string;
};

// One move in a tutoring turn.
export type AgentMove = DispatchMove | BranchMove | RewindMove;

// The seam itself. `receive` is woken by a Digest and returns the turn's ordered moves; the
// agent process emits the Dispatch moves over the socket in order and applies branch/rewind to
// the engine. Returning an empty array is a valid "nothing to do" turn.
export interface AgentPort {
  receive(digest: Digest): AgentMove[];
}
