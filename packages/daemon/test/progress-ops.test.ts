import { describe, expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req, VALID_QUIZ_PROPS } from "./helpers";

// Transient progress-chrome CanvasOps (progress-UX design §4): agentTool / agentText, and the
// daemon-pushed `usage` mirror from the reportUsage fold. The transport invariant: each rides the
// same not-journaled bypass as `trace`/`notice` — pushed STRAIGHT to the live canvas sink, never via
// canvasOpFor, never stored in the Canvas, and so NEVER replayed into a late-attach snapshot. A
// re-attaching renderer never re-sees a past progress tree.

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

describe("transient progress-chrome CanvasOps", () => {
  test("agentTool / agentText / usage push to the LIVE sink", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // agentTool start→end, agentText, and a usage report (daemon mirrors it to a `usage` op).
    d.handle(req("agentTool", { phase: "start", id: "t1", name: "mount_scene" }, 10, "c0", "s"));
    d.handle(
      req(
        "agentTool",
        { phase: "end", id: "t1", name: "mount_scene", ok: true, ms: 410 },
        11,
        "c1",
        "s",
      ),
    );
    d.handle(req("agentText", { text: "Binary search checks the middle." }, 12, "c2", "s"));
    d.handle(
      req("reportUsage", { inputTokens: 1500, outputTokens: 600, costUsd: 0.03 }, 13, "c3", "s"),
    );
    expect(ops).toEqual([
      { type: "tool", phase: "start", id: "t1", name: "mount_scene" },
      { type: "tool", phase: "end", id: "t1", name: "mount_scene", ok: true, ms: 410 },
      { type: "text", text: "Binary search checks the middle." },
      { type: "usage", totalTokens: 2100, costUsd: 0.03 },
    ]);
  });

  test("NONE of the three appear in a late-attach snapshot — only the real mount replays", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // A real mount IS Canvas state and replays. The three transient ops are fired but must not.
    d.handle(req("mount", { handle: "h1", artifact: QUIZ, placement: "flow" }, 10, "c0", "s"));
    d.handle(req("agentTool", { phase: "start", id: "t1", name: "grade" }, 11, "c1", "s"));
    d.handle(req("agentText", { text: "streaming prose" }, 12, "c2", "s"));
    d.handle(req("reportUsage", { inputTokens: 100, outputTokens: 50 }, 13, "c3", "s"));

    // Late attach: the snapshot replay must carry ONLY the mount.
    const replayed: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => replayed.push(op));
    expect(replayed).toEqual([{ type: "mount", handle: "h1", artifact: QUIZ, placement: "flow" }]);
    expect(replayed.some((o) => o.type === "tool" || o.type === "text" || o.type === "usage")).toBe(
      false,
    );
  });

  test("usage op omits cost when no adapter priced the turn (tokens-only header)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("reportUsage", { inputTokens: 10, outputTokens: 5 }, 10, "c0", "s"));
    expect(ops).toEqual([{ type: "usage", totalTokens: 15 }]);
  });

  test("a non-agent caller may not forward agentTool / agentText (agent-only side channel)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    for (const m of ["agentTool", "agentText"]) {
      const params = m === "agentTool" ? { phase: "start", id: "x", name: "n" } : { text: "x" };
      const r = d.handle(req(m, params, 10, "c0", "s", "renderer"));
      expect(r.result.outcome).toBe("refusal");
    }
  });

  test("agentTool / agentText leave no journal row (intercepted before the transaction)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    d.handle(req("agentTool", { phase: "start", id: "t1", name: "n" }, 10, "c0", "s"));
    d.handle(req("agentText", { text: "x" }, 11, "c1", "s"));
    const methods = d.journal.all().map((e) => e.request.method);
    expect(methods).not.toContain("agentTool");
    expect(methods).not.toContain("agentText");
  });
});
