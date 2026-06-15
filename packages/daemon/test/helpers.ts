import {
  type ArtifactRef,
  type DispatchContext,
  type DispatchRequest,
  type ItemBody,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import type { Dispatch } from "../src/index";

// Shared fixtures/builders for the Dispatch + Journal + replay tests. A small, readable,
// deterministic vocabulary — no opaque blobs. The recorded-session fixture under
// test/fixtures/ is produced by `recordSampleSession` here (the regeneration script lives
// in scripts/gen-fixture.ts), never hand-edited.

export const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];
export const MCQ: ItemBody = { format: "mcq", options: ["a", "b"], answerIndex: 0 };
export const REF: ArtifactRef = { artifact: "prefab", name: "quiz", props: {} };

// A schema-valid quiz-prefab props record. The daemon validates a prefab's props against its schema at
// mount (mount-props validation), so a bare `{item}` no longer mounts — tests that mount a quiz as a
// stand-in (for snapshot/push/lifecycle, not props content) use this so the mount actually succeeds.
export const VALID_QUIZ_PROPS = {
  item: "i1",
  activity: "a1",
  prompt: "p",
  context: "lesson" as const,
  hints: HINTS,
  mode: { format: "mcq" as const, options: ["a", "b"], answerIndex: 0 },
};

// A predict-output code-task body: the read-only starter prints "42"; the learner predicts stdout.
export const PREDICT_BODY: ItemBody = {
  format: "code_task",
  starter: "console.log(6 * 7);",
  executionCheck: "true",
  activity: "predict_output",
};

// A request builder with a fixed injected clock and calling session: no ambient time, ever.
// Each call carries its own callId so journal partitioning and verification have stable keys.
export function req(
  method: string,
  params: unknown,
  nowMs: number,
  callId: string,
  session?: string,
  caller: DispatchRequest["caller"] = "agent",
): DispatchRequest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId,
    caller,
    method,
    params,
    context: { nowMs, session } satisfies DispatchContext,
  };
}

// Drive one small, self-contained, clean (untainted) session entirely through Dispatch,
// in call order, advancing the injected clock deterministically. Every record read is one
// this session itself wrote, so verification replay over a fresh empty DB is byte-stable.
export function recordSampleSession(d: Dispatch, session = "fix-sess"): void {
  let t = 1_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session));

  call("openTrack", { id: "fix-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "fix-trk" });
  call("upsertConcept", {
    id: "fix-c1",
    label: "Borrowing",
    track: "fix-trk",
    prereqs: [],
    session,
  });
  call("openActivity", { id: "fix-a1", session, kind: "quiz" });
  call("propose", {
    proposal: {
      id: "fix-i1",
      graderType: "deterministic",
      prompt: "Which?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["fix-c1"],
      activityId: "fix-a1",
    },
    session,
  });
  // Reveal before any attempt: a documented Refusal path, captured in the fixture.
  call("record", {
    signal: { kind: "revealed", item: "fix-i1", learnerInitiated: true },
    session,
  });
  call("mayReveal", { item: "fix-i1" });
  call("ratify", { item: "fix-i1", verdict: "kept" });
  call("schedule", { item: "fix-i1" });
  call("record", {
    signal: {
      kind: "attempted",
      item: "fix-i1",
      activity: "fix-a1",
      response: "a",
      outcome: { adapter: "deterministic", correct: true },
      hintsUsed: 0,
      context: "lesson",
    },
    session,
  });
  call("record", {
    signal: { kind: "revealed", item: "fix-i1", learnerInitiated: true },
    session,
  });
  call("mastery", { concept: "fix-c1" });
  call("closeSession", { session });
}

// Drive a run_code + execution-graded session end-to-end through Dispatch (v0.2 step 3). Mounts a
// code Item, runs the code via run_code, then grades a predict-output attempt by execution. Every
// read is one this session wrote; the runs are deterministic under the injected seed, so
// verification replay over a fresh DB re-runs the sandbox byte-identically (ADR-0010). The replay
// fixture exercises run_code + execution grading in the verification path.
export function recordCodeSession(d: Dispatch, session = "code-fix"): void {
  let t = 3_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session));

  const CODE_BODY: ItemBody = {
    format: "code_task",
    starter: "console.log(6 * 7);",
    executionCheck: "true",
    activity: "predict_output",
  };

  call("openTrack", { id: "code-trk", topic: "JS", session });
  call("openSession", { id: session, track: "code-trk" });
  call("upsertConcept", {
    id: "code-c1",
    label: "Arithmetic",
    track: "code-trk",
    prereqs: [],
    session,
  });
  call("openActivity", { id: "code-a1", session, kind: "code" });
  call("propose", {
    proposal: {
      id: "code-i1",
      graderType: "deterministic",
      prompt: "What does this print?",
      body: CODE_BODY,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["code-c1"],
      activityId: "code-a1",
    },
    session,
  });
  call("ratify", { item: "code-i1", verdict: "kept" });
  call("schedule", { item: "code-i1" });
  // A scratch run of the code (run_code), then a correct predict-output attempt graded by execution.
  call("runCode", { source: "console.log(6 * 7);", language: "js" });
  call("gradeCodeAttempt", {
    item: "code-i1",
    activity: "code-a1",
    response: "42",
    hintsUsed: 0,
    context: "lesson",
  });
  // A wrong prediction too, for the Again path in the fixture.
  call("gradeCodeAttempt", {
    item: "code-i1",
    activity: "code-a1",
    response: "13",
    hintsUsed: 0,
    context: "lesson",
  });
  call("closeSession", { session });
}

// A gated walkthrough Scene whose step 1 gates on the proposed Item `gate-i1`.
export const GATED_SCENE = {
  version: 1 as const,
  root: { type: "text" as const, id: "t", spans: [{ text: "intro" }] },
  steps: [
    {
      name: "move",
      patch: [{ op: "replace" as const, path: "/root/spans/0/text", value: "moves" }],
    },
    { name: "predict", patch: [], gate: { item: "gate-i1" } },
    {
      name: "reveal",
      patch: [{ op: "replace" as const, path: "/root/spans/0/text", value: "uaf" }],
    },
  ],
};

// Drive a full gated walkthrough end-to-end through Dispatch: mount a gated Scene, walk onto the
// gate, get Refused past it with no attempt, attempt the gate Item, then cross it. Every record
// the session reads it itself wrote, so verification replay over a fresh DB is byte-stable. The
// gate Item stays PROPOSED (never ratified) — the proposed-Item gate path (ratify gates
// scheduling, never attempts). This is the v0.2 step-2 analogue of recordSampleSession.
export function recordGatedSession(d: Dispatch, session = "gate-fix"): void {
  let t = 2_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown) =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session));

  call("openTrack", { id: "gate-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "gate-trk" });
  call("upsertConcept", { id: "gate-c1", label: "Move", track: "gate-trk", prereqs: [], session });
  call("openActivity", { id: "gate-a1", session, kind: "lesson" });
  call("propose", {
    proposal: {
      id: "gate-i1",
      graderType: "deterministic",
      prompt: "After `let t = s;`, using `s` is?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["gate-c1"],
      activityId: "gate-a1",
    },
    session,
  });
  call("mount", { handle: "sc", artifact: { kind: "scene", scene: GATED_SCENE } });
  call("advanceStep", { handle: "sc", to: 1 }); // onto the gate step — permitted
  // Past the gate with no attempt: a documented Refusal path, captured in the fixture.
  call("advanceStep", { handle: "sc", to: 2 });
  call("record", {
    signal: {
      kind: "attempted",
      item: "gate-i1",
      activity: "gate-a1",
      response: "a",
      outcome: { adapter: "deterministic", correct: true },
      hintsUsed: 0,
      context: "gate",
    },
    session,
  });
  call("advanceStep", { handle: "sc", to: 2 }); // now permitted — the gate is crossed
  call("snapshot", {});
  call("closeSession", { session });
}

// Drive the v0.3 rung-aware component-trust path end-to-end through Dispatch (v0.3 prereqs §4/§6;
// ADR-0019/0020): a tainted session is REFUSED a fresh Generated Component, the renderer's
// review-to-unlock (approveComponent) records the session-scoped in-memory approval, and the same
// component then mounts; the renderer records the mount. The session is Restricted by an explicit paste
// (the restrictSession row is re-driven on replay so the fresh run reconstructs the restriction —
// ADR-0010 + ADR-0027). Every record the session reads it itself wrote, so verification replay over a
// fresh DB
// is byte-stable. The approval is in-memory, rebuilt on re-drive, so the refused→approved→mounted
// sequence replays identically. This is the trust-ladder analogue of recordCanvasSession.
export function recordComponentTrustSession(d: Dispatch, session = "trust-fix"): void {
  let t = 8_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown, caller: "agent" | "renderer" = "agent") =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session, caller));

  const SOURCE = "export default () => null;";
  const gc = {
    kind: "generated_component" as const,
    name: "viz",
    version: "1.0.0",
    source: SOURCE,
  };

  call("openTrack", { id: "trust-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "trust-trk" });
  // The session reads outside material — Restricted from here on (a Restricted session runs no unreviewed code).
  call(
    "restrictSession",
    { session, cause: { origin: "paste", detail: "pasted a doc" } },
    "renderer",
  );
  // A fresh Generated Component is Refused in the tainted session (the load-bearing property).
  call("mount", { handle: "h", artifact: gc });
  // The renderer's review-to-unlock, after the user reviewed the source — session-scoped, in-memory.
  // It carries the EXACT reviewed source (C2) so the mount verifies the artifact matches what was seen.
  call("approveComponent", { name: "viz", version: "1.0.0", source: SOURCE }, "renderer");
  // Now it mounts.
  call("mount", { handle: "h", artifact: gc });
  // The renderer records the mount for the (deferred-population) reuse metric — a no-op for an
  // unstored quarantined component, but the route is journaled and re-drives identically.
  call("recordComponentMount", { id: "viz@1.0.0" }, "renderer");
  call("snapshot", {});
  call("closeSession", { session });
}

// Drive the v0.3 T3 GENERATE flow end-to-end through Dispatch (v0.3 prereqs §3/§4/§6; exit criteria:
// "mount tainted+no-approval → Refused", "fresh T3 still demands review"). The full arc the step wires:
//   generate(code, manifest) → stored quarantined → mount in a CLEAN session OK → a SECOND (tainted)
//   session is REFUSED the same fresh component → review-to-unlock approves it → it mounts.
// The generate is a real DB write (deterministic); the clean mount, the tainted refusal, the approval
// envelope (in-memory, rebuilt on re-drive), and the post-approval mount all re-drive byte-identically.
// Two sessions over one Track prove the rung-aware check is per-session: approving in s2 never leaks to
// a fresh component, and the clean s1 mount of a quarantined component is normal T3. This is the
// generate-flow analogue of recordComponentTrustSession (which starts from an unstored component).
export function recordGenerateT3Session(
  d: Dispatch,
  clean = "gen-clean",
  tainted = "gen-tainted",
): void {
  let t = 9_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (
    method: string,
    params: unknown,
    session: string,
    caller: "agent" | "renderer" = "agent",
  ) => d.handle(req(method, params, next(), `gen-${n++}`, session, caller));

  const MANIFEST = {
    manifestVersion: 1 as const,
    name: "viz",
    version: "1.0.0",
    description: "a small bar chart",
    propsSchema: { type: "object", properties: {}, required: [] },
    events: [] as { name: string; payloadSchema: Record<string, unknown> }[],
    capabilities: ["none" as const],
    provenance: { sessionId: clean, tainted: false },
  };
  const SOURCE = `import { BoxRenderable } from "@opentui/core";\nexport default ({ container, ctx }) => container.add(new BoxRenderable(ctx, {}));`;
  const gc = {
    kind: "generated_component" as const,
    name: "viz",
    version: "1.0.0",
    source: SOURCE,
  };

  // A clean session: the agent searches the library first (reuse-before-generate), finds nothing, then
  // generates the component (stored quarantined) and mounts it — quarantined+clean is normal T3.
  call("openTrack", { id: "gen-trk", topic: "Rust", session: clean }, clean);
  call("openSession", { id: clean, track: "gen-trk" }, clean);
  call("searchComponents", { query: "bar chart" }, clean);
  call("generateComponent", { source: SOURCE, manifest: MANIFEST }, clean);
  call("mount", { handle: "h", artifact: gc }, clean);
  call("snapshot", {}, clean);

  // A SECOND session over the same Track, born Restricted (it read outside material). The SAME fresh
  // component is Refused (Restricted + not blessed/approved); the renderer's review-to-unlock approves
  // it for THIS session; it then mounts. Fresh T3 still demands review, every time (ADR-0019/0027).
  call("openSession", { id: tainted, track: "gen-trk" }, tainted);
  call(
    "restrictSession",
    { session: tainted, cause: { origin: "paste", detail: "pasted a doc" } },
    tainted,
    "renderer",
  );
  call("mount", { handle: "h", artifact: gc }, tainted);
  // The renderer reviews the stored source (C2) and unlocks it for THIS session, carrying that source.
  call("approveComponent", { name: "viz", version: "1.0.0", source: SOURCE }, tainted, "renderer");
  call("mount", { handle: "h", artifact: gc }, tainted);
  call("recordComponentMount", { id: "viz@1.0.0" }, tainted, "renderer");
  call("closeSession", { session: tainted }, tainted);
  call("closeSession", { session: clean }, clean);
}

// Drive a LIVE native-session loop end-to-end through Dispatch (live-session loop design): start
// the agent (scripted, a no-op in this socketless test Dispatch — its spawned:false is skipped in
// verify, like a startAgent always is), then the full canvas-mutating vocabulary the daemon pushes
// to a live renderer — mount a prefab, mount a gated Scene, patch it, walk onto the gate, attempt
// the gate Item, cross it, unmount. The pushes are DELIVERY of these journaled calls (never their
// own journal rows), so re-driving the calls reproduces the canvas state byte-identically — the
// replay seam the design names. Every record the session reads it itself wrote, so verification
// replay over a fresh DB is byte-stable. This is the live-loop analogue of recordGatedSession.
export function recordCanvasSession(d: Dispatch, session = "canvas-fix"): void {
  let t = 7_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown, caller: "agent" | "renderer" = "agent") =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session, caller));

  call("openTrack", { id: "canvas-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "canvas-trk" });
  // The CLI starts the agent right after opening a native session (scripted in tests, zero-token).
  call("startAgent", { adapter: "scripted" });
  call("upsertConcept", {
    id: "canvas-c1",
    label: "Move",
    track: "canvas-trk",
    prereqs: [],
    session,
  });
  call("openActivity", { id: "canvas-a1", session, kind: "lesson" });
  call("propose", {
    proposal: {
      id: "gate-i1",
      graderType: "deterministic",
      prompt: "After `let t = s;`, using `s` is?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["canvas-c1"],
      activityId: "canvas-a1",
    },
    session,
  });
  // A gated Scene mount → push a mount op; a patch → push a patch op. Mounted FIRST so it ENCODES
  // canvas-c1 (audit P0-1): the scene declares its Concept, recording an encoding moment that clears
  // the encode-before-test gate for the quiz below — a correct anchor→check arc, not a cold quiz.
  call("mount", {
    handle: "sc",
    artifact: { kind: "scene", scene: GATED_SCENE },
    concept: "canvas-c1",
  });
  // A prefab mount → push a mount op. The quiz tests gate-i1 (linked to canvas-c1), which the scene
  // above just encoded, so the encode-before-test gate passes. The props are schema-valid (the daemon
  // validates a prefab's props at mount), so the mount commits and re-drives identically.
  call("mount", {
    handle: "q",
    artifact: {
      kind: "prefab",
      name: "quiz",
      props: {
        item: "gate-i1",
        activity: "canvas-a1",
        prompt: "After `let t = s;`, using `s` is?",
        context: "lesson" as const,
        hints: HINTS,
        mode: MCQ,
      },
    },
  });
  call("patch", {
    handle: "sc",
    patch: [{ op: "replace", path: "/root/spans/0/text", value: "moved" }],
  });
  call("advanceStep", { handle: "sc", to: 1 }); // onto the gate step → push a step op
  // Past the gate with no attempt: a documented Refusal (no push — only committed routes deliver).
  call("advanceStep", { handle: "sc", to: 2 });
  call("record", {
    signal: {
      kind: "attempted",
      item: "gate-i1",
      activity: "canvas-a1",
      response: "a",
      outcome: { adapter: "deterministic", correct: true },
      hintsUsed: 0,
      context: "gate",
    },
    session,
  });
  call("advanceStep", { handle: "sc", to: 2 }); // now crosses → push a step op
  call("unmount", { handle: "q" }); // → push an unmount op
  call("closeSession", { session });
}

// Drive a session that exercises set_wake_policy end-to-end (v0.2 step 4): apply a per-session
// override (suppress quiz answers — the "withdraw" lever), record wrong attempts that the Registrar
// derives a record-shaped wrong-streak from, then re-override learner messages to immediate and emit
// one — the wake carries the composed struggle picture. Every record the session reads it itself
// wrote, so verification replay over a fresh DB is byte-stable (the wake-policy calls are journaled
// like any dispatch call and re-drive identically). The struggle-bearing Digests are pushed (not
// journaled), so replay re-derives them from the same call stream; the journal proves the route
// outcomes, the struggle unit tests prove the composed picture.
export function recordWakePolicySession(d: Dispatch, session = "wake-fix"): void {
  let t = 4_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (method: string, params: unknown, caller: "agent" | "renderer" = "agent") =>
    d.handle(req(method, params, next(), `${session}-${n++}`, session, caller));

  call("openTrack", { id: "wake-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "wake-trk" });
  call("upsertConcept", {
    id: "wake-c1",
    label: "Borrow",
    track: "wake-trk",
    prereqs: [],
    session,
  });
  call("openActivity", { id: "wake-a1", session, kind: "quiz" });
  call("propose", {
    proposal: {
      id: "wake-i1",
      graderType: "deterministic",
      prompt: "Which borrows immutably?",
      body: MCQ,
      hints: HINTS,
      artifactRef: REF,
      conceptLinks: ["wake-c1"],
      activityId: "wake-a1",
    },
    session,
  });
  // Withdraw: suppress quiz-answer wakes while the learner drills.
  call("setWakePolicy", { overrides: { quiz_answered: { wake: "suppress" } }, reason: "drilling" });
  // A suppressed mechanical event (no wake) plus two wrong attempts (record-shaped wrong-streak).
  const wrong = {
    kind: "attempted" as const,
    item: "wake-i1",
    activity: "wake-a1",
    response: "b",
    outcome: { adapter: "deterministic" as const, correct: false },
    hintsUsed: 0,
    context: "lesson" as const,
  };
  call(
    "emitEvent",
    { event: { kind: "quiz_answered", atMs: 4_006_000, item: "wake-i1", correct: false } },
    "renderer",
  );
  call("record", { signal: wrong, session });
  call("record", { signal: wrong, session });
  // Hover: an unknown EventKind override is Refused (captured in the fixture as a documented path).
  call("setWakePolicy", { overrides: { not_a_kind: { wake: "suppress" } } });
  // A clean override map (clear) then a learner message — the immediate wake carries struggle.
  call("setWakePolicy", { overrides: {} });
  call(
    "emitEvent",
    { event: { kind: "learner_message", atMs: 4_010_000, text: "I'm stuck" } },
    "renderer",
  );
  call("closeSession", { session });
}

// Drive an explain-back session judged ONLINE through Dispatch (v0.2 step 5): propose + schedule a
// judged Item with a rubric, submit the learner's explanation to the judge queue (offline review),
// then drain it as the `judge` caller — one confident verdict grades it, plus a below-confidence
// verdict on a second explain-back that defers to the learner self-grade. Every record the session
// reads it itself wrote, so verification replay over a fresh DB is byte-stable (the judge's verdicts
// are supplied directly, deterministically — the ScriptedJudge stands in for the model). This is the
// step-5 analogue of recordSampleSession; the replay fixture exercises the judge drain in CI.
export function recordJudgeSession(d: Dispatch, session = "judge-fix"): void {
  let t = 5_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (
    method: string,
    params: unknown,
    caller: "agent" | "renderer" | "judge" = "agent",
  ) => d.handle(req(method, params, next(), `${session}-${n++}`, session, caller));

  const RUBRIC = {
    version: 1 as const,
    criteria: [{ id: "c", description: "explains move semantics" }],
    confidenceThreshold: 0.7,
  };
  const EXPLAIN_BACK: ItemBody = {
    format: "explain_back",
    rubric: "say it back",
    judgeRubric: RUBRIC,
  };

  call("openTrack", { id: "judge-trk", topic: "Rust", session });
  call("openSession", { id: session, track: "judge-trk" });
  call("upsertConcept", { id: "judge-c1", label: "Own", track: "judge-trk", prereqs: [], session });
  call("openActivity", { id: "judge-a1", session, kind: "lesson" });
  for (const id of ["judge-e1", "judge-e2"]) {
    call("propose", {
      proposal: {
        id,
        graderType: "judged",
        prompt: "Explain ownership.",
        body: EXPLAIN_BACK,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["judge-c1"],
        activityId: "judge-a1",
      },
      session,
    });
    call("ratify", { item: id, verdict: "kept" });
    call("schedule", { item: id });
  }
  // Offline review enqueues both explain-backs onto the judge queue.
  call("startReview", {});
  for (const id of ["judge-e1", "judge-e2"]) {
    call("reviewNext", {});
    call("reviewSubmit", {
      signal: {
        kind: "attempted",
        item: id,
        activity: "judge-a1",
        response: `explanation of ${id}`,
        outcome: { adapter: "judged", report: { fsrsGrade: "good" } },
        hintsUsed: 0,
        context: "review",
      },
    });
  }
  call("reviewFinish", {});
  // The judge drains the queue: poll, grade the first confidently, defer the second below the floor.
  const first = call("judgeNext", {}, "judge");
  const firstId = (
    (first.result.outcome === "ok" ? first.result.value : null) as {
      id: number;
    } | null
  )?.id;
  call(
    "judgeSubmit",
    {
      id: firstId,
      verdict: { verdict: "solid", misconceptions: [], confidence: 0.92, rationale: "clear" },
    },
    "judge",
  );
  const second = call("judgeNext", {}, "judge");
  const secondId = (
    (second.result.outcome === "ok" ? second.result.value : null) as {
      id: number;
    } | null
  )?.id;
  // Below the floor: defers to the learner (no grade; notes attached).
  call(
    "judgeSubmit",
    {
      id: secondId,
      verdict: { verdict: "gaps", misconceptions: [], confidence: 0.4, rationale: "unsure" },
    },
    "judge",
  );
  // The renderer reads the deferred row's notes, then the learner self-grades it.
  call("judgeDeferred", {}, "renderer");
  call("judgeSelfGrade", { id: secondId, selfGrade: "hard" }, "renderer");
  call("closeSession", { session });
}

// Drive a learner-model MCP client session end-to-end through Dispatch (v0.2 step 6): a renderer
// lesson sets up a scheduled, due Item; then the `mcp` caller bootstraps its review session+activity
// (exactly as `tuitor mcp` does), reads the due queue + the learner profile, and records a review
// outcome through the ordinary `record` route — nobody bypasses the Registrar. Every record the
// session reads it itself wrote, so verification replay over a fresh DB is byte-stable. The replay
// fixture exercises the MCP surface (the `mcp` caller crossing the same Dispatch front door) in CI.
export function recordMcpSession(d: Dispatch, lesson = "mcp-lesson", review = "mcp-review"): void {
  let t = 6_000_000;
  const next = () => (t += 1000);
  let n = 0;
  const call = (
    method: string,
    params: unknown,
    session: string,
    caller: "renderer" | "mcp" = "renderer",
  ) => d.handle(req(method, params, next(), `mcp-${n++}`, session, caller));

  // The renderer lesson: a scheduled, due Item the external agent will review.
  call("openTrack", { id: "mcp-trk", topic: "Rust", session: lesson }, lesson);
  call("openSession", { id: lesson, track: "mcp-trk" }, lesson);
  call(
    "upsertConcept",
    { id: "mcp-c1", label: "Borrow", track: "mcp-trk", prereqs: [], session: lesson },
    lesson,
  );
  call("openActivity", { id: "mcp-la1", session: lesson, kind: "quiz" }, lesson);
  call(
    "propose",
    {
      proposal: {
        id: "mcp-i1",
        graderType: "deterministic",
        prompt: "Which borrows immutably?",
        body: MCQ,
        hints: HINTS,
        artifactRef: REF,
        conceptLinks: ["mcp-c1"],
        activityId: "mcp-la1",
      },
      session: lesson,
    },
    lesson,
  );
  call("ratify", { item: "mcp-i1", verdict: "kept" }, lesson);
  call("schedule", { item: "mcp-i1" }, lesson);

  // The MCP client (the `mcp` caller): bootstrap a review session+activity, read, then record.
  call(
    "learnTrack",
    { track: "track:mcp-review", topic: "MCP review", session: review },
    review,
    "mcp",
  );
  call("openActivity", { id: "mcp-ra1", session: review, kind: "review" }, review, "mcp");
  call("dueReviews", {}, review, "mcp");
  call("mastery", { concept: "mcp-c1" }, review, "mcp");
  // record_outcome maps onto the ordinary `record` route — a self-asserted review attempt.
  call(
    "record",
    {
      signal: {
        kind: "attempted",
        item: "mcp-i1",
        activity: "mcp-ra1",
        response: "(mcp)",
        outcome: { adapter: "self_asserted", selfGrade: "good" },
        hintsUsed: 0,
        context: "review",
      },
      session: review,
    },
    review,
    "mcp",
  );
  call("dueReviews", {}, review, "mcp");
  call("closeSession", { session: review }, review, "mcp");
  call("closeSession", { session: lesson }, lesson);
}
