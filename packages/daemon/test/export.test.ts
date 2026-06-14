import { describe, expect, test } from "bun:test";
import type { ItemProposal } from "../src/index";
import { HINTS, harness, MCQ, PREFAB_REF, seedScheduled } from "./conductor-helpers";

// The Anki export bridge read (v0.4 ecosystem bridge). reg.exportItems returns every SCHEDULED,
// FSRS-backed Item plus the Concept-id -> label map the CLI turns into tags — UNBOUNDED (the whole
// schedule, not a recap window), optionally scoped to one Track. All front/back/tag derivation lives
// in the CLI; this read is pure record-shaped memory with no taint seam (mirrors subjectOverview).

describe("registrar.exportItems — scheduled-only, track-scoped, with Concept labels", () => {
  test("returns only scheduled (FSRS-backed) Items — proposed/ratified are excluded", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1");
    // A proposed-but-never-scheduled Item (no FSRS, status 'proposed') must not appear in an export.
    const proposal: ItemProposal = {
      id: "p1",
      graderType: "deterministic",
      prompt: "prompt-p1",
      body: MCQ,
      hints: HINTS,
      artifactRef: PREFAB_REF,
      conceptLinks: ["c1"],
      activityId: "a1",
    };
    expect(h.reg.propose(proposal, "sess", false).ok).toBe(true);

    const out = h.reg.exportItems();
    expect(out.items.map((i) => i.id)).toEqual(["s1"]);
    expect(out.items[0]?.fsrs).toBeDefined();
  });

  test("track scoping selects only the requested Track's scheduled Items", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1");
    // A second Track with its own Concept + scheduled Item.
    h.reg.openTrack("trk2", "Go", "sess", false);
    h.reg.upsertConcept("c2", "Goroutines", "trk2", [], "sess", false);
    const proposal: ItemProposal = {
      id: "s2",
      graderType: "deterministic",
      prompt: "prompt-s2",
      body: MCQ,
      hints: HINTS,
      artifactRef: PREFAB_REF,
      conceptLinks: ["c2"],
      activityId: "a1",
    };
    expect(h.reg.propose(proposal, "sess", false).ok).toBe(true);
    expect(h.reg.ratify("s2", "kept").ok).toBe(true);
    expect(h.reg.schedule("s2").ok).toBe(true);

    expect(h.reg.exportItems("trk").items.map((i) => i.id)).toEqual(["s1"]);
    expect(h.reg.exportItems("trk2").items.map((i) => i.id)).toEqual(["s2"]);
    // Unbounded (no track) spans both Tracks.
    expect(
      h.reg
        .exportItems()
        .items.map((i) => i.id)
        .sort(),
    ).toEqual(["s1", "s2"]);
  });

  test("returns the Concept-id -> label map for every linked Concept", () => {
    const h = harness();
    seedScheduled(h.reg, "s1", "c1");
    // seedScheduled upserts the Concept with label === id; rename it (upsert updates the label) so the
    // map's resolution is observable, not an id echoing itself.
    h.reg.upsertConcept("c1", "Borrowing", "trk", [], "sess", false);
    const out = h.reg.exportItems("trk");
    expect(out.labels.c1).toBe("Borrowing");
  });

  test("an empty Track exports no Items and no labels — never a crash", () => {
    const h = harness();
    const out = h.reg.exportItems("trk");
    expect(out.items).toEqual([]);
    expect(out.labels).toEqual({});
  });
});
