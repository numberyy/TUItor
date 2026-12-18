import { describe, expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req, VALID_QUIZ_PROPS } from "./helpers";

// Transient CanvasOps: agentText, and the daemon-pushed `usage` mirror from the reportUsage fold. The
// transport invariant: each rides the same not-journaled bypass as `notice` — pushed STRAIGHT to the
// live canvas sink, never via canvasOpFor, never stored in the Canvas, and so NEVER replayed into a
// late-attach snapshot.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

function openSession(db: ReturnType<typeof openDb>, session: string) {
  const reg = new Registrar(db, () => 1);
  if (!db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get())
    reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", false);
}

const QUIZ = { kind: "prefab" as const, name: "quiz", props: VALID_QUIZ_PROPS };

describe("transient CanvasOps", () => {
  test("agentText / usage push to the LIVE sink", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // agentText, and a usage report (daemon mirrors it to a `usage` op).
    d.handle(req("agentText", { text: "Binary search checks the middle." }, 12, "c2", "s"));
    d.handle(
      req("reportUsage", { inputTokens: 1500, outputTokens: 600, costUsd: 0.03 }, 13, "c3", "s"),
    );
    expect(ops).toEqual([
      { type: "text", text: "Binary search checks the middle." },
      { type: "usage", totalTokens: 2100, costUsd: 0.03 },
    ]);
  });

  test("neither appears in a late-attach snapshot — only the real mount replays", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // A real mount IS Canvas state and replays. The transient ops are fired but must not.
    d.handle(req("mount", { handle: "h1", artifact: QUIZ, placement: "flow" }, 10, "c0", "s"));
    d.handle(req("agentText", { text: "tutor text" }, 12, "c2", "s"));
    d.handle(req("reportUsage", { inputTokens: 100, outputTokens: 50 }, 13, "c3", "s"));

    // Late attach: the snapshot replay must carry ONLY the mount.
    const replayed: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => replayed.push(op));
    expect(replayed).toEqual([{ type: "mount", handle: "h1", artifact: QUIZ, placement: "flow" }]);
    expect(replayed.some((o) => o.type === "text" || o.type === "usage")).toBe(false);
  });

  test("usage op omits cost when no adapter priced the turn (tokens-only header)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("reportUsage", { inputTokens: 10, outputTokens: 5 }, 10, "c0", "s"));
    expect(ops).toEqual([{ type: "usage", totalTokens: 15 }]);
  });

  test("a non-agent caller may not forward agentText (agent-only side channel)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const r = d.handle(req("agentText", { text: "x" }, 10, "c0", "s", "renderer"));
    expect(r.result.outcome).toBe("refusal");
  });
});
