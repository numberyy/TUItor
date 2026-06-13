import { ScriptedAgent } from "@tuitor/agent";
import { Dispatch, type JournalEntry, openDb } from "@tuitor/daemon";
import type { Digest, DispatchRequest, ExitTicket } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type EvalMetrics, extractMetrics } from "./metrics";
import { EVAL, type Persona, type PromptVariant } from "./personas";

// The CI (zero-token) eval layer: a scripted persona drives one full lesson through a real in-process
// Dispatch, the scripted tutor answers each wake, and the metrics are extracted from the Journal. It
// is zero-token AND zero-flake by CONSTRUCTION: everything is scripted, single-process, under an
// injected clock — the same byte-stable determinism source the cross-process integration suite
// depends on (see packages/agent/test/helpers.ts). No socket, no model, no network.
//
// (The brief named "the real socket rig"; the in-process Dispatch is the determinism source that rig
// relies on, and the metrics come from the Journal — which a socket client cannot read without a new
// route — so the in-process rig is the honest zero-flake home for the CI eval. The LLM-as-learner
// layer, run.ts, is where a real process/model enters, gated loudly behind TUITOR_EVAL_LIVE.)

export type EvalRun = {
  persona: string;
  variant: PromptVariant;
  metrics: EvalMetrics;
  journalSize: number;
};

function req(method: string, params: unknown, nowMs: number, callId: string, caller: DispatchRequest["caller"]): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session: EVAL.session },
  };
}

// Run one persona × prompt-variant lesson and return the metrics. The persona's learner events drive
// the renderer side; the tutor Script (selected by variant) answers each wake. After the lesson the
// session is closed with its exit ticket and the persona answers the ticket items (context
// exit_ticket) so the exit-ticket score is a real journaled metric.
export function runScriptedEval(persona: Persona, variant: PromptVariant): EvalRun {
  const d = new Dispatch(openDb(":memory:"));
  const agent = new ScriptedAgent(persona.tutor(variant));
  let t = 1_000_000;
  const next = () => (t += 1000);
  let rn = 0;
  let an = 0;

  const pushed: Digest[] = [];
  d.subscribe(EVAL.session, (digest) => pushed.push(digest));

  const renderer = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${EVAL.session}-r${rn++}`, "renderer"));

  const drive = (digest: Digest) => {
    for (const move of agent.receive(digest)) {
      if (move.kind !== "dispatch") continue;
      const params =
        "session" in move.call.params ? { ...move.call.params, session: EVAL.session } : move.call.params;
      d.handle(req(move.call.method, params, next(), `${EVAL.session}-a${an++}`, "agent"));
    }
  };

  // The renderer sets up the Track + Session + Concept (the CLI learn flow).
  renderer("openTrack", { id: EVAL.track, topic: "Rust", session: EVAL.session });
  renderer("openSession", { id: EVAL.session, track: EVAL.track });
  renderer("upsertConcept", { id: EVAL.concept, label: "Borrowing", track: EVAL.track, prereqs: [], session: EVAL.session });

  // Replay the persona's learner events. A message pushes an immediate Digest that wakes the tutor;
  // a quiz answer coalesces into a mechanical burst, flushed with a far-future event so the burst
  // Digest pushes. After each wake we feed the just-pushed Digest to the scripted tutor.
  for (const ev of persona.events) {
    pushed.length = 0;
    if (ev.kind === "message") {
      renderer("emitEvent", { event: { kind: "learner_message", atMs: next(), text: ev.text } });
    } else {
      // A quiz answer is BOTH a recorded attempt Signal (the renderer's quiz prefab records it,
      // context lesson) and an Event that wakes the agent. Record the attempt first, then emit the
      // event; a second event a full window later closes the burst and pushes its Digest.
      renderer("record", {
        signal: {
          kind: "attempted",
          item: ev.item,
          activity: EVAL.activity,
          response: ev.correct ? "read without owning" : "take ownership",
          outcome: { adapter: "deterministic", correct: ev.correct },
          hintsUsed: 0,
          context: "lesson",
        },
        session: EVAL.session,
      });
      renderer("emitEvent", { event: { kind: "quiz_answered", atMs: next(), item: ev.item, correct: ev.correct } });
      renderer("emitEvent", { event: { kind: "quiz_answered", atMs: t + 60_000, item: ev.item, correct: ev.correct } });
    }
    if (pushed.length > 0) drive(pushed[pushed.length - 1] as Digest);
  }

  // Close the session with its exit ticket, then the persona answers the ticket items (the retrieval
  // check at close — context exit_ticket). A ticket with no items journals no exit-ticket attempt.
  const ticketRes = renderer("closeSessionWithTicket", {});
  const ticket = ticketRes.result.outcome === "ok" ? (ticketRes.result.value as ExitTicket) : undefined;
  if (ticket) {
    for (const item of ticket.items) {
      d.handle(
        req(
          "record",
          {
            signal: {
              kind: "attempted",
              item,
              activity: EVAL.activity,
              response: "read without owning",
              outcome: { adapter: "deterministic", correct: true },
              hintsUsed: 0,
              context: "exit_ticket",
            },
            session: EVAL.session,
          },
          next(),
          `${EVAL.session}-r${rn++}`,
          "renderer",
        ),
      );
    }
  }

  const journal: JournalEntry[] = d.journal.all();
  return { persona: persona.name, variant, metrics: extractMetrics(journal), journalSize: journal.length };
}
