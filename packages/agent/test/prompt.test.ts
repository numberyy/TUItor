import { describe, expect, test } from "bun:test";
import { PEDAGOGY_PROMPT } from "../src/prompt";

// Pins on the pedagogy prompt's load-bearing rules (live-dogfood findings, 2026-07-05). These are
// deliberately substring pins, same posture as tools.test.ts's visual-catalog pin: the prompt is a
// frozen constant (ADR-0011 — the byte-identical cached prefix), so a rule silently edited away IS
// the regression, and a cheap string pin catches it with no model in the loop. Each pin names the
// live failure it guards against, so a future re-wording knows what behavior it must preserve.

describe("PEDAGOGY_PROMPT — live-dogfood rule pins", () => {
  // Canvas-request compliance (owner: "MAKE IT SPIN?"): asked "animate the pendulum", the agent DID
  // mount the animation but then mounted a worked example with placement:"focus" in the SAME turn,
  // folding the animation away. The rule: an explicit visual request is the turn's ONE move — comply
  // first, teach the next wake.
  test("an explicit visual request is the turn's one move — nothing mounts on top of it", () => {
    expect(PEDAGOGY_PROMPT).toContain("Visual-request compliance");
    expect(PEDAGOGY_PROMPT).toContain("that visual IS the turn's one move");
    // The mechanism the rule protects against: a later focus mount folds the requested visual away.
    expect(PEDAGOGY_PROMPT).toContain("a later focus mount FOLDS");
  });

  // Learner-memory starvation (live db: 24 Items, 2 attempts across ALL history): lessons under-mint
  // retrieval Items and end on exposition, so FSRS/mastery/review show nothing. The rule: every
  // taught Concept mints at least one Item and reaches an attempted retrieval before it is done.
  test("every taught Concept mints a reviewable Item and reaches an attempted retrieval", () => {
    expect(PEDAGOGY_PROMPT).toContain("MINTS at least one reviewable");
    expect(PEDAGOGY_PROMPT).toContain("Never progressSyllabus a Concept to");
    expect(PEDAGOGY_PROMPT).toContain("all-teach-no-test");
  });

  // Cache discipline (ADR-0011): the prompt must be a static constant — no per-session or per-turn
  // interpolation. A template hole (${...}) surviving into the string means someone made it dynamic,
  // which busts the byte-identical prefix the whole caching story rests on.
  test("the prompt is a fully-resolved static string (no unresolved template holes)", () => {
    expect(PEDAGOGY_PROMPT).not.toContain("${");
  });
});
