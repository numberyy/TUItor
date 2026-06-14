import { describe, expect, test } from "bun:test";
import type { CanvasOp, DispatchResponse, MountArtifact, Scene } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// The webSearch route (G8): grounding a lesson with web content RESTRICTS the session via the SAME
// trust mechanism ingestion uses (RestrictionCause origin "web"). The load-bearing properties:
//   - a webSearch flips the session Restricted (origin "web") and journals the cause;
//   - the persistent RESTRICTED banner (notice) fires once for the learner;
//   - a Restricted-by-web session still mounts a T2 scene (our trusted code drawing data);
//   - a fresh T3 generated component in that session is review-gated (Refused → review-to-unlock);
//   - a session that never searches stays Trusted (a fresh T3 just mounts).

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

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
const GC_SOURCE = "export default () => null;";
function gc(name: string, version: string): MountArtifact {
  return { kind: "generated_component", name, version, source: GC_SOURCE };
}

function ok(r: DispatchResponse): unknown {
  expect(r.result.outcome).toBe("ok");
  if (r.result.outcome !== "ok") throw new Error("expected ok");
  return r.result.value;
}
function refusal(r: DispatchResponse) {
  expect(r.result.outcome).toBe("refusal");
  if (r.result.outcome !== "refusal") throw new Error("expected refusal");
  return r.result.refusal;
}

describe("webSearch route restricts the session (G8)", () => {
  test("a webSearch flips the session Restricted with origin web", () => {
    const { db, d } = mk();
    openSession(db, "s");
    expect(d.sessionRestricted("s")).toBe(false);
    const v = ok(
      d.handle(req("webSearch", { query: "latest TS release", session: "s" }, 10, "w0", "s")),
    );
    expect((v as { restricted: boolean }).restricted).toBe(true);
    expect(d.sessionRestricted("s")).toBe(true);
    // The journaled cause carries origin "web".
    const row = db
      .query<{ request: string }, [string]>(
        "SELECT request FROM journal WHERE session_id = ? AND method = 'restrictSession'",
      )
      .get("s");
    expect(row).not.toBeNull();
    expect(JSON.parse(row?.request ?? "{}").params.cause.origin).toBe("web");
  });

  test("a non-searching session stays Trusted", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // No webSearch — a fresh T3 just mounts (Trusted).
    ok(d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 10, "c0", "s")));
    expect(d.sessionRestricted("s")).toBe(false);
  });

  test("the webSearch restriction fires the persistent RESTRICTED banner once", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    ok(
      d.handle(req("webSearch", { query: "today's date in history", session: "s" }, 10, "w0", "s")),
    );
    const notices = ops.filter((o) => o.type === "notice");
    expect(notices.length).toBe(1);
    const notice = notices[0];
    if (notice?.type !== "notice") throw new Error("expected notice");
    expect(notice.persistent).toBe(true);
    expect(notice.text).toContain("web search");
  });

  test("a web-Restricted session still mounts a T2 scene, but review-gates a fresh T3", () => {
    const { db, d } = mk();
    openSession(db, "s");
    ok(d.handle(req("webSearch", { query: "current Rust edition", session: "s" }, 10, "w0", "s")));
    // T2 scene mounts freely — our trusted code drawing the searched data.
    ok(
      d.handle(
        req("mount", { handle: "sc", artifact: { kind: "scene", scene: SCENE } }, 11, "c1", "s"),
      ),
    );
    // A fresh T3 generated component is review-gated.
    const r = refusal(
      d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 12, "c2", "s")),
    );
    expect(r.refused).toBe("mount");
    expect(r.permitted.some((p) => p.method === "approveComponent")).toBe(true);
  });

  test("re-searching is idempotent — the banner fires once, the cause stays web", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    ok(d.handle(req("webSearch", { query: "q1", session: "s" }, 10, "w0", "s")));
    ok(d.handle(req("webSearch", { query: "q2", session: "s" }, 11, "w1", "s")));
    expect(ops.filter((o) => o.type === "notice").length).toBe(1);
    const rows = db
      .query<{ request: string }, [string]>(
        "SELECT request FROM journal WHERE session_id = ? AND method = 'restrictSession' AND json_extract(request, '$.callId') LIKE '%:restrict'",
      )
      .all("s");
    expect(rows.length).toBe(1);
    expect(JSON.parse(rows[0]?.request ?? "{}").params.cause.origin).toBe("web");
  });
});
