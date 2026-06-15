import { describe, expect, test } from "bun:test";
import type { CanvasOp, Scene } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req, VALID_QUIZ_PROPS } from "./helpers";

// The Canvas-push seam (live-session loop design §1): after an authoritative Canvas-mutating route
// (mount/patch/unmount/advanceStep) commits, the matching CanvasOp is pushed to the session's
// canvas subscriber. Pushes are DELIVERY of already-journaled calls — the daemon stays
// authoritative. A late attach replays the current mounts first (snapshot), then streams deltas. A
// renderer `step_advanced` event echo flows through the wake economy, NEVER the canvas sink, so a
// gate is never crossed off-protocol by a push. No ambient clock — every call carries its own nowMs.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// A session so the taint subject exists; mount state is in-memory.
function openSession(db: ReturnType<typeof openDb>, session: string) {
  const reg = new Registrar(db, () => 1);
  const hasTrack = db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get();
  if (!hasTrack) reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", false);
}

const SCENE: Scene = {
  version: 1,
  root: { type: "text", id: "t", spans: [{ text: "intro" }] },
};

const QUIZ = { kind: "prefab" as const, name: "quiz", props: VALID_QUIZ_PROPS };

describe("Canvas push delivery", () => {
  test("a mount pushes a mount op carrying the live artifact + placement", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("mount", { handle: "h1", artifact: QUIZ, placement: "flow" }, 10, "c0", "s"));
    expect(ops).toEqual([{ type: "mount", handle: "h1", artifact: QUIZ, placement: "flow" }]);
  });

  test("a patch pushes a patch op carrying the request's JSON-Patch ops", () => {
    const { db, d } = mk();
    openSession(db, "s");
    d.handle(
      req("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE } }, 10, "c0", "s"),
    );
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op)); // subscribe AFTER mount → snapshot then deltas
    ops.length = 0; // drop the late-attach snapshot, keep only deltas
    const patch = [{ op: "replace" as const, path: "/root/spans/0/text", value: "moved" }];
    d.handle(req("patch", { handle: "sc", patch }, 11, "c1", "s"));
    expect(ops).toEqual([{ type: "patch", handle: "sc", patch }]);
  });

  test("an unmount pushes an unmount op", () => {
    const { db, d } = mk();
    openSession(db, "s");
    d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    ops.length = 0;
    d.handle(req("unmount", { handle: "h1" }, 11, "c1", "s"));
    expect(ops).toEqual([{ type: "unmount", handle: "h1" }]);
  });

  test("an advanceStep pushes a step op at the new authoritative step", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // A two-step ungated scene so advanceStep crosses no gate.
    const scene: Scene = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "a" }] },
      steps: [
        { name: "one", patch: [{ op: "replace", path: "/root/spans/0/text", value: "b" }] },
        { name: "two", patch: [{ op: "replace", path: "/root/spans/0/text", value: "c" }] },
      ],
    };
    d.handle(req("mount", { handle: "sc", artifact: { kind: "scene", scene } }, 10, "c0", "s"));
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    ops.length = 0;
    d.handle(req("advanceStep", { handle: "sc", to: 1 }, 11, "c1", "s"));
    expect(ops).toEqual([{ type: "step", handle: "sc", step: 1 }]);
  });

  test("a Refused mutation pushes nothing (only committed routes deliver)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // Unmounting a handle that was never mounted Refuses → no op.
    d.handle(req("unmount", { handle: "ghost" }, 10, "c0", "s"));
    expect(ops).toHaveLength(0);
  });

  test("a renderer step-event echo does NOT push a canvas op (pedagogy stays in the protocol)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // step_advanced is a renderer ECHO of a crossing — it flows through emitEvent (the wake
    // economy), never moves Canvas state, and must never produce a canvas push. Only the
    // authoritative advanceStep route pushes.
    d.handle(
      req(
        "emitEvent",
        { event: { kind: "step_advanced", atMs: 1000, handle: "sc", from: 0, to: 1 } },
        1000,
        "e0",
        "s",
        "renderer",
      ),
    );
    expect(ops).toHaveLength(0);
  });

  test("sessions are isolated: one session's mutation never reaches another's canvas sink", () => {
    const { db, d } = mk();
    openSession(db, "A");
    openSession(db, "B");
    const a: CanvasOp[] = [];
    const b: CanvasOp[] = [];
    d.subscribeCanvas("A", (op) => a.push(op));
    d.subscribeCanvas("B", (op) => b.push(op));
    d.handle(req("mount", { handle: "h", artifact: QUIZ }, 10, "c0", "A"));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
  });

  test("a re-subscribe replaces the canvas sink without leaking the old", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const stale: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => stale.push(op));
    const fresh: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => fresh.push(op));
    d.handle(req("mount", { handle: "h", artifact: QUIZ }, 10, "c0", "s"));
    expect(stale).toHaveLength(0); // the replaced sink is silent
    expect(fresh).toHaveLength(1);
  });

  test("a mutation with no canvas subscriber is dropped (not queued)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // No subscriber: the mount commits, its push has nowhere to go, the snapshot it would have
    // produced is already in the mounts (caught by the late-attach below). Then subscribe.
    d.handle(req("mount", { handle: "h", artifact: QUIZ }, 10, "c0", "s"));
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // Exactly the late-attach snapshot of the one mount — no replay of the past delta.
    expect(ops).toEqual([{ type: "mount", handle: "h", artifact: QUIZ, placement: "flow" }]);
  });
});

describe("Canvas late attach (snapshot-first)", () => {
  test("on subscribe the current mounts are pushed first (mount order), then deltas stream", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // Two mounts BEFORE anyone subscribes.
    d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    const scene = { kind: "scene" as const, scene: SCENE };
    d.handle(req("mount", { handle: "h2", artifact: scene }, 11, "c1", "s"));
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // Late attach: one mount op per active mount, in mount order.
    expect(ops.map((o) => o.type)).toEqual(["mount", "mount"]);
    expect(ops.map((o) => (o.type === "mount" ? o.handle : null))).toEqual(["h1", "h2"]);
    // THEN a fresh delta streams.
    d.handle(req("unmount", { handle: "h1" }, 12, "c2", "s"));
    expect(ops[2]).toEqual({ type: "unmount", handle: "h1" });
  });

  test("the late-attach mount carries the LIVE patched artifact, not the one first mounted", () => {
    const { db, d } = mk();
    openSession(db, "s");
    d.handle(
      req("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE } }, 10, "c0", "s"),
    );
    d.handle(
      req(
        "patch",
        { handle: "sc", patch: [{ op: "replace", path: "/root/spans/0/text", value: "patched" }] },
        11,
        "c1",
        "s",
      ),
    );
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    expect(ops).toHaveLength(1);
    const op = ops[0];
    if (op?.type !== "mount" || op.artifact.kind !== "scene")
      throw new Error("expected scene mount");
    // The patched text — the Canvas keeps mount.artifact in step with patches for warm resume.
    expect(op.artifact.scene.root).toMatchObject({ spans: [{ text: "patched" }] });
  });

  // F-STEP: a late-attach snapshot of a WALKED Scene must carry its authoritative step, not base
  // (-1). Without `step` on the mount op the renderer re-mounts at base and diverges from
  // MountState.step. Mutation-check: drop the `step:` from subscribeCanvas's snapshot mount and this
  // goes RED (the op carries no step).
  test("the late-attach snapshot mount of a walked Scene carries its authoritative step", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const scene: Scene = {
      version: 1,
      root: { type: "text", id: "t", spans: [{ text: "a" }] },
      steps: [
        { name: "one", patch: [{ op: "replace", path: "/root/spans/0/text", value: "b" }] },
        { name: "two", patch: [{ op: "replace", path: "/root/spans/0/text", value: "c" }] },
      ],
    };
    d.handle(req("mount", { handle: "sc", artifact: { kind: "scene", scene } }, 10, "c0", "s"));
    d.handle(req("advanceStep", { handle: "sc", to: 1 }, 11, "c1", "s")); // walk to step 1
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op)); // late attach → snapshot
    expect(ops).toHaveLength(1);
    const op = ops[0];
    if (op?.type !== "mount") throw new Error("expected a snapshot mount op");
    expect(op.step).toBe(1); // the authoritative fold, not base (-1)
  });

  // F-STEP (delta side): a fresh Scene mount op carries step -1 (base), so the op is the one shape
  // both the snapshot and the delta deliver. Mutation-check: drop `step:` from canvasOpFor's mount
  // branch and the carried step becomes undefined.
  test("a fresh Scene mount op carries its base step (-1)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(
      req("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE } }, 10, "c0", "s"),
    );
    const op = ops[0];
    if (op?.type !== "mount") throw new Error("expected a mount op");
    expect(op.step).toBe(-1);
  });

  // A prefab mount op carries no step (Scene-only field) — the additive shape stays clean for the
  // non-Scene case, so the existing prefab-mount assertions keep their exact `toEqual` shape.
  test("a prefab mount op carries no step (Scene-only)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    const op = ops[0];
    if (op?.type !== "mount") throw new Error("expected a mount op");
    expect(op.step).toBeUndefined();
  });

  // F-COMMIT: a canvas push fires only AFTER the transaction commits. When journal.append throws
  // mid-transaction the call rolls back, so a live canvas subscriber must receive ZERO ops — the
  // renderer never shows a mutation the daemon discarded. Mutation-check: deliver the op inline
  // (sink(op) instead of staging it via pendingPushes) and this goes RED (one op leaks).
  test("a journal-failure rollback delivers no canvas op to a live subscriber (F-COMMIT)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.journal.append = () => {
      throw new Error("disk full");
    };
    const res = d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    expect(res.result.outcome).toBe("error"); // the failure is loud, not a Refusal
    expect(ops).toHaveLength(0); // and the rolled-back mount pushed nothing
  });

  // F-COMMIT (digest side): the pre-existing digest push in ingestEvent is deferred the same way. A
  // journal-failure rollback of an emitEvent must wake no subscriber. Mutation-check: deliver the
  // digest inline and this goes RED.
  test("a journal-failure rollback delivers no digest to a subscriber (F-COMMIT)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const digests: unknown[] = [];
    d.subscribe("s", (dg) => digests.push(dg));
    d.journal.append = () => {
      throw new Error("disk full");
    };
    // A learner_message is an immediate-wake event → a Digest, normally pushed to the subscriber.
    const res = d.handle(
      req(
        "emitEvent",
        { event: { kind: "learner_message", atMs: 1000, text: "stuck" } },
        1000,
        "e0",
        "s",
        "renderer",
      ),
    );
    expect(res.result.outcome).toBe("error");
    expect(digests).toHaveLength(0); // the rolled-back event woke nobody
  });

  // F-COMMIT (happy path): a COMMITTED mutation still delivers its push — the deferral only suppresses
  // delivery on rollback, never on success. (Guards against a mutation that just drops every push.)
  test("a committed mutation still delivers its canvas op (deferral suppresses only on rollback)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    const res = d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    expect(res.result.outcome).toBe("ok");
    expect(ops).toHaveLength(1);
  });

  test("subscribing to a session with nothing mounted pushes no snapshot ops", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    expect(ops).toHaveLength(0);
  });

  test("unsubscribe stops delivery; a later mutation reaches no sink", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    const unsub = d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("mount", { handle: "h1", artifact: QUIZ }, 10, "c0", "s"));
    expect(ops).toHaveLength(1);
    unsub();
    d.handle(req("mount", { handle: "h2", artifact: QUIZ }, 11, "c1", "s"));
    expect(ops).toHaveLength(1); // no more deliveries after unsubscribe
  });
});
