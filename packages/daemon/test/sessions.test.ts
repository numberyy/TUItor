import { describe, expect, test } from "bun:test";
import { DEFAULT_WARM_WINDOW_MS } from "@tuitor/schemas";
import { Canvas, Conductor, openDb, Registrar, Sessions } from "../src/index";
import { HINTS, MCQ, PREFAB_REF } from "./conductor-helpers";

// Warm/cold resume (ADR-0013; doc 7 §1), exercised entirely through the injected clock — no
// wall reads, no sleeps. The decision is a function of one number: how long the latest Session
// had been idle when resumed, against the warm window. Every boundary the design names gets a
// named test (exactly-at, one-before, one-after), plus the cold-path shapes (closed Session, no
// prior Session ever) and the recap composition under scarcity.

const TRACK = "trk";
const WARM = DEFAULT_WARM_WINDOW_MS;

type Built = {
  reg: Registrar;
  canvas: Canvas;
  conductor: Conductor;
  sessions: Sessions;
  clock: { (): number; advance: (ms: number) => void; set: (v: number) => void };
};

function mkClock(start = 1_000_000) {
  let t = start;
  const c = (() => t) as Built["clock"];
  c.advance = (ms) => {
    t += ms;
  };
  c.set = (v) => {
    t = v;
  };
  return c;
}

// A fresh stack with a controllable clock and the given warm window. The Track exists; whether a
// prior Session does is up to each test (so the no-prior path is reachable).
function build(window = WARM, start = 1_000_000): Built {
  const clock = mkClock(start);
  const db = openDb(":memory:");
  const reg = new Registrar(db, clock);
  const canvas = new Canvas();
  const conductor = new Conductor(db, reg, canvas, clock);
  const sessions = new Sessions(reg, canvas, conductor, clock, window);
  reg.openTrack(TRACK, "Rust", "boot", false);
  return { reg, canvas, conductor, sessions, clock };
}

// Seed one Item scheduled (and thus due now) in the named session, linked to its own Concept.
// Inlined rather than reusing the conductor harness so this file owns its own session/activity.
function seed(b: Built, session: string, id: string, concept: string, track = TRACK): void {
  b.reg.upsertConcept(concept, concept, track, [], session, false);
  b.reg.openActivity(`act-${id}`, session, "lesson");
  const proposed = b.reg.propose(
    {
      id,
      graderType: "deterministic",
      prompt: `prompt-${id}`,
      body: MCQ,
      hints: HINTS,
      artifactRef: PREFAB_REF,
      conceptLinks: [concept],
      activityId: `act-${id}`,
    },
    session,
    false,
  );
  if (!proposed.ok) throw new Error(proposed.refusal.reason);
  b.reg.ratify(id, "kept");
  b.reg.schedule(id);
}

describe("warm/cold resume decision (injected clock)", () => {
  test("no prior Session ever -> cold, reason no_prior_session, fresh Session opened", () => {
    const b = build();
    const res = b.sessions.resume(TRACK, "fresh");
    expect(res.ok).toBe(true);
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    expect(res.value.reason).toBe("no_prior_session");
    expect(res.value.session).toBe("fresh");
    const latest = b.reg.latestSession(TRACK);
    expect(latest?.id).toBe("fresh");
    expect(latest?.closed_ms).toBeNull();
    expect(latest?.last_activity_ms).toBe(b.clock());
  });

  test("idle one ms before the window -> warm", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.clock.advance(WARM - 1);
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "warm") throw new Error("expected warm");
    expect(res.value.session).toBe("prior");
    expect(res.value.idleMs).toBe(WARM - 1);
    expect(b.reg.latestSession(TRACK)?.id).toBe("prior"); // no fresh Session opened
  });

  test("idle exactly at the window -> warm (inclusive boundary)", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.clock.advance(WARM);
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "warm") throw new Error("expected warm at boundary");
    expect(res.value.idleMs).toBe(WARM);
  });

  test("idle one ms past the window -> cold, reason window_lapsed", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.clock.advance(WARM + 1);
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    expect(res.value.reason).toBe("window_lapsed");
    expect(res.value.session).toBe("fresh");
  });

  test("a closed prior Session is always cold, even within the window", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.reg.closeSession("prior"); // closes at the current clock, well within the window
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    expect(res.value.reason).toBe("session_closed");
  });

  test("a config-overridden tighter window flips a would-be-warm idle to cold", () => {
    const b = build(1000); // 1-second warm window
    b.reg.openSession("prior", TRACK, false);
    b.clock.advance(1001);
    const res = b.sessions.resume(TRACK, "fresh");
    expect(res.ok && res.value.mode).toBe("cold");
  });

  test("resuming a Track that was never started is a clean Refusal, not an FK crash", () => {
    const b = build();
    const res = b.sessions.resume("track:never", "fresh");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.refusal.refused).toBe("resumeTrack");
    expect(res.refusal.permitted[0]?.method).toBe("learnTrack");
  });
});

describe("warm restore carries the Canvas mounts", () => {
  test("a half-answered quiz mount re-mounts as it was (handle + placement + full artifact)", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    // The renderer had a quiz mounted in flow when the learner walked away. The full Prefab
    // invocation (name + props) rides the restore so the renderer re-mounts it exactly — without
    // it warm resume cannot rebuild the quiz at all (ADR-0013; roadmap 01 exit criterion 4).
    const props = { item: "i1", prompt: "Pass a String by value?" };
    b.canvas.mount("prior", "q", { kind: "prefab", name: "quiz", props }, "flow");
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "warm") throw new Error("expected warm");
    expect(res.value.restore).toEqual([
      { handle: "q", placement: "flow", artifactRef: { kind: "prefab", name: "quiz", props } },
    ]);
  });

  test("a warm restore carries a Scene's live patched tree, not the tree first mounted", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    const scene = {
      version: 1 as const,
      root: { type: "code" as const, id: "n0", source: "fn main() {}", language: "rust" },
    };
    b.canvas.mount("prior", "s", { kind: "scene", scene }, "pinned");
    // Patch the mounted Scene the way the learner's session would have, then resume. The restore
    // must carry the *current* tree (post-patch), so the renderer rebuilds where they left off.
    const patched = b.canvas.patch("prior", "s", [
      { op: "replace", path: "/root/source", value: "fn main() { todo!() }" },
    ]);
    if (!patched.ok) throw new Error(patched.refusal.reason);
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "warm") throw new Error("expected warm");
    const restored = res.value.restore[0];
    expect(restored?.handle).toBe("s");
    expect(restored?.placement).toBe("pinned");
    if (restored?.artifactRef?.kind !== "scene") throw new Error("expected a scene artifact");
    expect(restored.artifactRef.scene.root).toEqual({
      type: "code",
      id: "n0",
      source: "fn main() { todo!() }",
      language: "rust",
    });
  });

  test("warm restore preserves mount order across multiple mounts", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.canvas.mount("prior", "a", { kind: "prefab", name: "quiz", props: { item: "i1" } }, "flow");
    b.canvas.mount("prior", "b", { kind: "prefab", name: "quiz", props: { item: "i2" } }, "pinned");
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "warm") throw new Error("expected warm");
    expect(res.value.restore.map((m) => m.handle)).toEqual(["a", "b"]);
  });
});

describe("cold-resume recap composition under scarcity", () => {
  test("zero eligible Items -> empty recap (a returning learner with no memory starts fresh)", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    b.reg.closeSession("prior");
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    expect(res.value.recapItems).toEqual([]);
  });

  test("fewer eligible than the recap wants -> a shorter recap, never padding", () => {
    const b = build();
    b.reg.openSession("prior", TRACK, false);
    seed(b, "prior", "i1", "c1"); // one due Item (a fresh scheduled card is due now)
    b.reg.closeSession("prior");
    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    expect(res.value.recapItems).toEqual(["i1"]);
  });

  test("the recap is Track-scoped: resuming Track A never surfaces Track B's Items", () => {
    const b = build();
    // A second Track with its own due Item, lived in its own Session.
    b.reg.openTrack("trkB", "Go", "bootB", false);
    b.reg.openSession("priorB", "trkB", false);
    seed(b, "priorB", "bItem", "cB", "trkB"); // due Item belonging to Track B
    b.reg.closeSession("priorB");
    // Track A has its own prior Session and due Item.
    b.reg.openSession("prior", TRACK, false);
    seed(b, "prior", "aItem", "cA"); // due Item belonging to Track A
    b.reg.closeSession("prior");

    const res = b.sessions.resume(TRACK, "fresh");
    if (!res.ok || res.value.mode !== "cold") throw new Error("expected cold");
    // Resuming Track A: only Track A's Item appears; Track B's leak is excluded.
    expect(res.value.recapItems).toEqual(["aItem"]);
  });
});
