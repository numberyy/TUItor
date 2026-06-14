import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot, DispatchResponse, MountState, Scene } from "@tuitor/schemas";
import { Dispatch, openDb, Registrar } from "../src/index";
import { req } from "./helpers";

// Canvas lifecycle through Dispatch (doc 6 §2; ADR-0007, ADR-0019). Mount/patch/unmount/
// snapshot ride the same envelope as every other call; the taint check is a mount
// precondition at Dispatch, before the Canvas sees the artifact. Every Refusal path named in
// the step is its own test, and the boundary/edge cases each get one.

function mk() {
  const db = openDb(":memory:");
  return { db, d: new Dispatch(db) };
}

// A session is needed only so the taint subject exists; mount state itself is in-memory. The
// track is shared and created once (lazily) so two sessions can share a DB.
function openSession(db: ReturnType<typeof openDb>, session: string, tainted: boolean) {
  const reg = new Registrar(db, () => 1);
  const hasTrack = db.query<{ id: string }, []>("SELECT id FROM tracks WHERE id = 't'").get();
  if (!hasTrack) reg.openTrack("t", "Rust", session, false);
  reg.openSession(session, "t", tainted);
}

const CODE_SCENE: Scene = {
  version: 1,
  root: {
    type: "code",
    id: "n1",
    source: "let x = 1;\nlet y = 2;",
    language: "rust",
    highlight: [{ line: 1 }],
  },
};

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

describe("Mount / patch / unmount / snapshot lifecycle", () => {
  test("a prefab mounts, snapshots as a semantic echo, and unmounts", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const mounted = ok(
      d.handle(
        req(
          "mount",
          {
            handle: "h1",
            artifact: { kind: "prefab", name: "quiz", props: { item: "i1" } },
            placement: "flow",
          },
          10,
          "c0",
          "s",
        ),
      ),
    ) as MountState;
    expect(mounted.kind).toBe("prefab");
    expect(mounted.placement).toBe("flow");

    const snap = ok(d.handle(req("snapshot", {}, 11, "c1", "s"))) as CanvasSnapshot;
    expect(snap.mounts.length).toBe(1);
    expect(snap.mounts[0]?.handle).toBe("h1");
    expect(snap.mounts[0]?.sceneVersion).toBeUndefined(); // prefabs carry no scene version
    // The echo carries the full Prefab invocation so a warm resume can re-mount it (ADR-0013).
    expect(snap.mounts[0]?.artifact).toEqual({
      kind: "prefab",
      name: "quiz",
      props: { item: "i1" },
    });

    ok(d.handle(req("unmount", { handle: "h1" }, 12, "c2", "s")));
    const after = ok(d.handle(req("snapshot", {}, 13, "c3", "s"))) as CanvasSnapshot;
    expect(after.mounts.length).toBe(0);
  });

  test("a scene mounts at version 1 and a patch bumps the running version", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const m = ok(
      d.handle(
        req(
          "mount",
          { handle: "sc", artifact: { kind: "scene", scene: CODE_SCENE } },
          10,
          "c0",
          "s",
        ),
      ),
    ) as MountState;
    expect(m.kind).toBe("scene");
    expect(m.sceneVersion).toBe(1);

    const patched = ok(
      d.handle(
        req(
          "patch",
          {
            handle: "sc",
            patch: [{ op: "replace", path: "/root/source", value: "let z = 3;" }],
          },
          11,
          "c1",
          "s",
        ),
      ),
    ) as MountState;
    expect(patched.sceneVersion).toBe(2);

    const snap = ok(d.handle(req("snapshot", {}, 12, "c2", "s"))) as CanvasSnapshot;
    expect(snap.mounts[0]?.sceneVersion).toBe(2);
  });

  test("snapshot of a session with nothing mounted is an empty echo, not a Refusal", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const snap = ok(d.handle(req("snapshot", {}, 10, "c0", "s"))) as CanvasSnapshot;
    expect(snap.mounts).toEqual([]);
    expect(snap.session).toBe("s");
  });

  test("mounts are per-session: one session's handle never appears in another's snapshot", () => {
    const { db, d } = mk();
    openSession(db, "A", false);
    openSession(db, "B", false);
    d.handle(
      req("mount", { handle: "h", artifact: { kind: "scene", scene: CODE_SCENE } }, 10, "c0", "A"),
    );
    const snapB = ok(d.handle(req("snapshot", {}, 11, "c1", "B"))) as CanvasSnapshot;
    expect(snapB.mounts.length).toBe(0);
  });
});

describe("Mount Refusal paths (each named)", () => {
  test("focus placement now mounts (v0.3 full-terminal takeover; the Canvas records the placement)", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const m = ok(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "scene", scene: CODE_SCENE }, placement: "focus" },
          10,
          "c0",
          "s",
        ),
      ),
    ) as MountState;
    expect(m.placement).toBe("focus");
    // The Canvas stays policy/state — it records `focus`; the renderer's Shell.mountFocus owns geometry.
    const snap = ok(d.handle(req("snapshot", {}, 11, "c1", "s"))) as CanvasSnapshot;
    expect(snap.mounts[0]?.placement).toBe("focus");
  });

  test("overlay placement is Refused (render-deferred in v0.1; the honest steer)", () => {
    // `overlay` has no renderer in v0.1 — the live driver floors it to a card so the session survives,
    // but the daemon Refuses it here so the agent learns the placement is unsupported instead of seeing
    // a silent degrade. flow/pinned/focus all render.
    const { db, d } = mk();
    openSession(db, "s", false);
    const r = refusal(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "scene", scene: CODE_SCENE }, placement: "overlay" },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("overlay");
  });

  test("a fresh Generated Component is Refused in a Restricted session (restriction at Dispatch)", () => {
    const { db, d } = mk();
    openSession(db, "s", true); // session born Restricted
    expect(d.sessionRestricted("s")).toBe(true);
    const r = refusal(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "generated_component", name: "viz", version: "1.0.0" } },
          10,
          "c0",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.reason).toContain("unreviewed code");
  });

  test("the SAME Generated Component mounts in a clean session (the check is the taint, not the kind)", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const m = ok(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "generated_component", name: "viz", version: "1.0.0" } },
          10,
          "c0",
          "s",
        ),
      ),
    ) as MountState;
    expect(m.kind).toBe("generated_component");
  });

  test("Prefabs and Scenes mount fine in a tainted session (same exposure as data)", () => {
    const { db, d } = mk();
    openSession(db, "s", true);
    ok(
      d.handle(
        req(
          "mount",
          { handle: "p", artifact: { kind: "prefab", name: "quiz", props: {} } },
          10,
          "c0",
          "s",
        ),
      ),
    );
    ok(
      d.handle(
        req(
          "mount",
          { handle: "sc", artifact: { kind: "scene", scene: CODE_SCENE } },
          11,
          "c1",
          "s",
        ),
      ),
    );
  });

  test("double mount of the same handle is Refused (unmount first)", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    ok(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "scene", scene: CODE_SCENE } },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(
        req(
          "mount",
          { handle: "h", artifact: { kind: "scene", scene: CODE_SCENE } },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("mount");
    expect(r.permitted[0]?.method).toBe("unmount");
  });

  test("a malformed artifact kind Refuses cleanly at the params seam, never crashes", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const r = refusal(
      d.handle(req("mount", { handle: "h", artifact: { kind: "bogus" } }, 10, "c0", "s")),
    );
    expect(r.refused).toBe("mount");
  });
});

describe("Patch Refusal paths (each named)", () => {
  function withScene() {
    const { db, d } = mk();
    openSession(db, "s", false);
    ok(
      d.handle(
        req(
          "mount",
          { handle: "sc", artifact: { kind: "scene", scene: CODE_SCENE } },
          10,
          "c0",
          "s",
        ),
      ),
    );
    return { db, d };
  }

  test("patch against a nonexistent mount is Refused", () => {
    const { d } = withScene();
    const r = refusal(
      d.handle(
        req(
          "patch",
          { handle: "nope", patch: [{ op: "replace", path: "/root/source", value: "x" }] },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("patch");
    expect(r.reason).toContain("no mount");
  });

  test("patch against a nonexistent path is Refused", () => {
    const { d } = withScene();
    const r = refusal(
      d.handle(
        req(
          "patch",
          { handle: "sc", patch: [{ op: "replace", path: "/root/nonexistent", value: "x" }] },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("patch");
  });

  test("patch after unmount is Refused (the handle is gone)", () => {
    const { d } = withScene();
    ok(d.handle(req("unmount", { handle: "sc" }, 11, "c1", "s")));
    const r = refusal(
      d.handle(
        req(
          "patch",
          { handle: "sc", patch: [{ op: "replace", path: "/root/source", value: "x" }] },
          12,
          "c2",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("patch");
  });

  test("patch against a prefab (non-Scene) mount is Refused", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    ok(
      d.handle(
        req(
          "mount",
          { handle: "p", artifact: { kind: "prefab", name: "quiz", props: {} } },
          10,
          "c0",
          "s",
        ),
      ),
    );
    const r = refusal(
      d.handle(
        req(
          "patch",
          { handle: "p", patch: [{ op: "replace", path: "/root/source", value: "x" }] },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("patch");
    expect(r.reason).toContain("not a patchable Scene");
  });

  test("a patch that produces an invalid Scene is Refused and leaves the live tree untouched", () => {
    const { d } = withScene();
    // Removing the node's required `type` makes the discriminated union fail to re-parse.
    const r = refusal(
      d.handle(
        req(
          "patch",
          { handle: "sc", patch: [{ op: "remove", path: "/root/type" }] },
          11,
          "c1",
          "s",
        ),
      ),
    );
    expect(r.refused).toBe("patch");
    // The live tree still patches afterward — the failed patch did not corrupt it.
    const after = ok(
      d.handle(
        req(
          "patch",
          { handle: "sc", patch: [{ op: "replace", path: "/root/language", value: "ts" }] },
          12,
          "c2",
          "s",
        ),
      ),
    ) as MountState;
    expect(after.sceneVersion).toBe(2); // bumped once: the failed patch never counted
  });
});

describe("Unmount Refusal", () => {
  test("unmounting an unknown handle is Refused, never a silent success", () => {
    const { db, d } = mk();
    openSession(db, "s", false);
    const r = refusal(d.handle(req("unmount", { handle: "ghost" }, 10, "c0", "s")));
    expect(r.refused).toBe("unmount");
  });
});
