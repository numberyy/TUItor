import { describe, expect, test } from "bun:test";
import type { CanvasOp } from "@tuitor/schemas";
import { restrictionNotice } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// Persisted always-trust + the in-frame RESTRICTED notice (ADR-0027 slice 3). The learner can vouch
// for an outside source so the next session opens Trusted (per-source-path, stored daemon-side); the
// routes are RENDERER-ONLY so a malicious file can never trust itself; and the moment a session
// becomes Restricted, a plain-English notice is pushed to its live frame so restriction is no longer
// invisible. Default stays RESTRICTED — a path absent from the table is untrusted.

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

const r = (method: string, params: unknown, caller: "renderer" | "agent" = "renderer") =>
  req(method, params, 100, `tc-${method}`, undefined, caller);

describe("Persisted always-trust (ADR-0027 slice 3)", () => {
  test("trustSource persists per-path; isSourceTrusted reads it back; default is untrusted", () => {
    const { d } = mk();
    expect(
      (d.handle(r("isSourceTrusted", { path: "/n.md" })).result as { value: { trusted: boolean } })
        .value.trusted,
    ).toBe(false);
    d.handle(r("trustSource", { path: "/n.md" }));
    expect(
      (d.handle(r("isSourceTrusted", { path: "/n.md" })).result as { value: { trusted: boolean } })
        .value.trusted,
    ).toBe(true);
  });

  test("the trust survives a fresh Dispatch over the same DB (honored next session)", () => {
    const db = openDb(":memory:");
    new Dispatch(db).handle(r("trustSource", { path: "/keep.md" }));
    // A NEW Dispatch (a later session/daemon) over the same DB still sees it.
    const res = new Dispatch(db).handle(r("isSourceTrusted", { path: "/keep.md" }));
    expect((res.result as { value: { trusted: boolean } }).value.trusted).toBe(true);
  });

  test("listTrustedSources returns every path, newest first", () => {
    const db = openDb(":memory:");
    const d = new Dispatch(db);
    d.handle(req("trustSource", { path: "/a.md" }, 100, "c0", undefined, "renderer"));
    d.handle(req("trustSource", { path: "/b.md" }, 200, "c1", undefined, "renderer"));
    const value = (
      d.handle(r("listTrustedSources", {})).result as {
        value: { sources: { path: string; trustedMs: number }[] };
      }
    ).value;
    expect(value.sources.map((s) => s.path)).toEqual(["/b.md", "/a.md"]);
    expect(value.sources[0]?.trustedMs).toBe(200);
  });

  test("forgetTrustedSource removes it and reports whether a row was there", () => {
    const { d } = mk();
    d.handle(r("trustSource", { path: "/gone.md" }));
    const removed = (
      d.handle(r("forgetTrustedSource", { path: "/gone.md" })).result as {
        value: { removed: boolean };
      }
    ).value.removed;
    expect(removed).toBe(true);
    expect(
      (
        d.handle(r("isSourceTrusted", { path: "/gone.md" })).result as {
          value: { trusted: boolean };
        }
      ).value.trusted,
    ).toBe(false);
    // Forgetting a path that was never trusted reports false (so the CLI can say "wasn't on the list").
    expect(
      (
        d.handle(r("forgetTrustedSource", { path: "/never.md" })).result as {
          value: { removed: boolean };
        }
      ).value.removed,
    ).toBe(false);
  });

  test("the trust routes are RENDERER-ONLY — the agent can never trust a source", () => {
    const { d } = mk();
    // A malicious file's agent must not be able to mark itself trusted (the load-bearing property).
    for (const method of ["trustSource", "forgetTrustedSource"]) {
      const res = d.handle(r(method, { path: "/evil.md" }, "agent"));
      expect(res.result.outcome).toBe("refusal");
    }
    // And the agent's refused trustSource left no row behind.
    expect(
      (
        d.handle(r("isSourceTrusted", { path: "/evil.md" })).result as {
          value: { trusted: boolean };
        }
      ).value.trusted,
    ).toBe(false);
  });
});

describe("In-frame RESTRICTED notice (ADR-0027 slice 3)", () => {
  test("becoming Restricted pushes a plain-English notice to the live frame", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "ingestion", detail: "ingested notes.md" } },
        10,
        "c0",
        "s",
        "renderer",
      ),
    );
    const notices = ops.filter((o) => o.type === "notice");
    expect(notices).toHaveLength(1);
    const notice = notices[0] as { type: "notice"; level: string; text: string };
    expect(notice.level).toBe("info");
    expect(notice.text).toBe(
      restrictionNotice({ origin: "ingestion", detail: "ingested notes.md" }),
    );
    expect(notice.text).toContain("outside source");
    expect(notice.text).toContain("pause for your review");
  });

  test("the notice fires exactly once — an idempotent re-restriction pushes nothing", () => {
    const { db, d } = mk();
    openSession(db, "s");
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "first" } },
        10,
        "c0",
        "s",
        "renderer",
      ),
    );
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "paste", detail: "second" } },
        11,
        "c1",
        "s",
        "renderer",
      ),
    );
    expect(ops.filter((o) => o.type === "notice")).toHaveLength(1);
  });

  test("no live subscriber → the notice is simply dropped (headless caller still restricts)", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // No subscribeCanvas: a headless restriction must not throw and must still set the flag.
    d.handle(
      req(
        "restrictSession",
        { session: "s", cause: { origin: "ingestion", detail: "x" } },
        10,
        "c0",
        "s",
        "renderer",
      ),
    );
    expect(d.sessionRestricted("s")).toBe(true);
  });

  test("late-attach catch-up: a renderer attaching to an already-Restricted session still gets the notice", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // The ingestion-entry ordering: runLearn restricts the session BEFORE the live session subscribes,
    // so the notice staged at restriction time had no sink and was dropped. The catch-up must re-emit it
    // when the renderer finally attaches — otherwise an ingested lesson never shows why it's Restricted.
    d.handle(
      req(
        "restrictSession",
        {
          session: "s",
          cause: { origin: "ingestion", detail: "ingested notes.md", sourcePath: "/abs/notes.md" },
        },
        10,
        "c0",
        "s",
        "renderer",
      ),
    );
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    const notices = ops.filter((o) => o.type === "notice") as { type: "notice"; text: string }[];
    expect(notices).toHaveLength(1);
    expect(notices[0]?.text).toContain("outside source");
    expect(notices[0]?.text).toContain("pause for your review");
  });
});

// ADR-0027 slice 4 — "approve & always trust this source". An ingestion restriction carries the
// outside-source PATH; the daemon retains it (sticky, first-cause) so a later fresh-T3 review pane can
// offer "approve & always trust this source", which persists that path. The path rides the
// review_component op only when an ingest set one — a paste/memory_out restriction has no single path.
describe("restriction source path → review pane trustPath (ADR-0027 slice 4)", () => {
  const gc = (name: string, version: string) => ({
    kind: "generated_component" as const,
    name,
    version,
    source: "export default () => null;",
  });

  function reviewOpAfterFreshMount(origin: "ingestion" | "paste", cause: object) {
    const { db, d } = mk();
    openSession(db, "s");
    d.handle(req("restrictSession", { session: "s", cause }, 10, "c0", "s", "renderer"));
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    // A fresh quarantined T3 in the now-Restricted session is Refused, which pushes review_component.
    d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 11, "c1", "s"));
    void origin;
    return ops.find((o) => o.type === "review_component");
  }

  test("an ingestion restriction surfaces the source path as trustPath on the review pane", () => {
    const op = reviewOpAfterFreshMount("ingestion", {
      origin: "ingestion",
      detail: "ingested notes.md",
      sourcePath: "/abs/notes.md",
    });
    expect(op).toBeDefined();
    if (op?.type !== "review_component") throw new Error("expected review_component");
    expect(op.trustPath).toBe("/abs/notes.md");
  });

  test("a paste restriction carries NO trustPath (no single source to vouch for)", () => {
    const op = reviewOpAfterFreshMount("paste", { origin: "paste", detail: "pasted text" });
    expect(op).toBeDefined();
    if (op?.type !== "review_component") throw new Error("expected review_component");
    expect(op.trustPath).toBeUndefined();
  });

  test("the source path is sticky to the FIRST cause — a later memory_out re-restriction never clobbers it", () => {
    const { db, d } = mk();
    openSession(db, "s");
    // First cause: an ingest with a path.
    d.handle(
      req(
        "restrictSession",
        {
          session: "s",
          cause: { origin: "ingestion", detail: "ingested a.md", sourcePath: "/a.md" },
        },
        10,
        "c0",
        "s",
        "renderer",
      ),
    );
    // A later memory_out restriction (no path) is idempotent — it must not overwrite the retained path.
    d.handle(
      req(
        "restrictSession",
        {
          session: "s",
          cause: { origin: "memory_out", detail: "loaded 1 record", records: ["x"] },
        },
        11,
        "c1",
        "s",
        "renderer",
      ),
    );
    const ops: CanvasOp[] = [];
    d.subscribeCanvas("s", (op) => ops.push(op));
    d.handle(req("mount", { handle: "h", artifact: gc("viz", "1.0.0") }, 12, "c2", "s"));
    const review = ops.find((o) => o.type === "review_component");
    if (review?.type !== "review_component") throw new Error("expected review_component");
    expect(review.trustPath).toBe("/a.md");
  });
});
