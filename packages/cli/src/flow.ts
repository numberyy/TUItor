import {
  type DispatchResponse,
  PROTOCOL_VERSION,
  type ResumePlan,
  ResumePlan as ResumePlanSchema,
} from "@tuitor/schemas";

// The learn/resume orchestration (roadmap 01 CLI; doc 7 §1). `tuitor learn "<topic>"` creates or
// reopens a Track and runs the Syllabus propose→ratify flow; bare `tuitor` resumes — warm
// (restore the sitting) or cold (a fresh Session whose agent warms up by revisiting recent work). The flow is written
// over a small request seam so it is driven in-process in tests (a LocalDispatch wrapper) exactly
// as it runs over the socket in production, with no terminal and no tokens.
//
// All of pedagogy and the warm/cold decision live in the daemon (the Registrar and the Sessions
// coordinator) — this module only sequences Dispatch calls and acts on the ResumePlan. The clock
// and id minting are injected so a recorded learn/resume replays byte-stably (ADR-0010): the CLI
// is a client, but its calls still ride the one injected clock into the Journal.

// What the flow needs to talk to Dispatch: send a request envelope, get a response. The socket
// client and an in-process Dispatch both satisfy this; the flow never touches wire framing.
export interface Caller {
  send(method: string, params: Record<string, unknown>, nowMs: number): Promise<DispatchResponse>;
}

// Deterministic seams the flow needs: the clock (ADR-0010) and the id minters. Ids must be
// unique and stable for the Journal; injecting them keeps a recorded session reproducible.
export type FlowDeps = {
  clock: () => number;
  trackId: (topic: string) => string;
  sessionId: () => string;
};

// A Track id from a topic: a lowercase slug, so `tuitor learn "Rust Ownership"` twice reopens the
// same Track (doc 7 §1 — learn creates-or-reopens). Non-alphanumeric runs collapse to one dash.
export function slugTrack(topic: string): string {
  const slug = topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `track:${slug || "untitled"}`;
}

function okValue(res: DispatchResponse): unknown {
  // A Refusal is the teaching rules saying no (pedagogy); an internal error is a real failure
  // (a lost DB write, a bug) — distinct outcomes that must not be conflated (finding). Surface
  // each as its own thrown error so a failing call never looks like a pedagogical refusal.
  if (res.result.outcome === "refusal") {
    throw new Error(`Dispatch refused ${res.callId}: ${res.result.refusal.reason}`);
  }
  if (res.result.outcome === "error") {
    throw new Error(`Dispatch internal error ${res.callId}: ${res.result.error.message}`);
  }
  return res.result.value;
}

// `tuitor learn "<topic>"`: create-or-reopen the Track and open this sitting's Session, then run
// the Syllabus propose→ratify flow. The agent proposes the Syllabus (a list of Concept ids) via
// its AgentPort; the learner ratifies on a renderer card. In the headless v0.1 CLI path the
// proposal is supplied by the caller (the lesson loop's agent or, in tests, a fixture), and
// ratification is the learner's `approved` set — the same propose→ratify pattern as Items, with
// the Registrar the only writer. Returns the Track/Session ids the lesson loop then attaches to.
export async function learn(
  caller: Caller,
  topic: string,
  deps: FlowDeps,
  syllabus?: { concepts: string[]; approved: string[] },
): Promise<{ track: string; session: string; reopened: boolean }> {
  const track = deps.trackId(topic);
  const session = deps.sessionId();
  const opened = okValue(
    await caller.send("learnTrack", { track, topic, session }, deps.clock()),
  ) as { reopened: boolean };

  if (syllabus && syllabus.concepts.length > 0) {
    // Concepts must exist before the Syllabus can reference them (the Registrar enforces the
    // edge). The agent authors them; here each is a flat Concept with no prereqs (the v0.4
    // mastery-aware planner adds structure — doc 7 §1).
    for (const concept of syllabus.concepts) {
      okValue(
        await caller.send(
          "upsertConcept",
          { id: concept, label: concept, track, prereqs: [], session },
          deps.clock(),
        ),
      );
    }
    okValue(
      await caller.send(
        "proposeSyllabus",
        { track, concepts: syllabus.concepts, session },
        deps.clock(),
      ),
    );
    okValue(
      await caller.send("ratifySyllabus", { track, approved: syllabus.approved }, deps.clock()),
    );
  }

  return { track, session, reopened: opened.reopened };
}

// Bare `tuitor`: resume the given Track. The daemon decides warm vs cold against the injected
// clock and the warm window and opens the fresh Session itself on the cold path; the CLI just
// hands it a candidate id (used only if cold) and acts on the returned plan. The plan is parsed
// against the schema so an unknown mode is a typed error, never a silent wrong branch.
export async function resume(caller: Caller, track: string, deps: FlowDeps): Promise<ResumePlan> {
  const newSession = deps.sessionId();
  const res = await caller.send("resumeTrack", { track, newSession }, deps.clock());
  return ResumePlanSchema.parse(okValue(res));
}

// One human-readable line describing a ResumePlan — what `tuitor` prints as it reconnects, in
// CONTEXT vocabulary. Warm restores the sitting; cold opens with the tutor warming up by revisiting
// recent work (or a clean start when no memory exists yet). The cold warm-up is the agent's opening
// turn (it revisits recentStruggles/decayForecast from its frozen prefix) — NOT a daemon-armed recap
// quiz (the offline-review session, `tuitor review`, is the real quiz surface). recapItems is the
// daemon's count of revisitable work, used here only to phrase the line honestly.
export function describeResume(plan: ResumePlan): string {
  if (plan.mode === "warm") {
    return `warm resume: restoring your sitting (${plan.restore.length} on screen, idle ${plan.idleMs}ms)`;
  }
  if (plan.recapItems.length > 0) {
    return `cold resume (${plan.reason}): warming up by revisiting recent work (${plan.recapItems.length} item(s))`;
  }
  return `cold resume (${plan.reason}): starting fresh`;
}

// The protocol version the CLI speaks — re-exported so index.ts and tests share one source.
export const CLI_PROTOCOL_VERSION = PROTOCOL_VERSION;
