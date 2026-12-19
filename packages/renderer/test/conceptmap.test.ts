import { describe, expect, test } from "bun:test";
import type { SkillMap } from "@tuitor/schemas";
import { ConceptMapRenderable } from "../src/conceptmap";
import { setupRenderer } from "./helpers";

// `tuitor model` (spec 12 §6.4): the skill map — each Concept's level 0–5 with the lesson's own map
// rows, its due cards and the misconceptions its answers showed. Enter continues the course, q quits.

const MAP: SkillMap = {
  track: "track:binary-search",
  topic: "Binary search",
  targetLevel: 4,
  phase: "teach",
  overall: 0.375,
  concepts: [
    { id: "halving", label: "rule out half", level: 3, due: 2, misconceptions: [] },
    {
      id: "bounds",
      label: "lo and hi updates",
      level: 0,
      provisional: 2,
      due: 0,
      misconceptions: ["you keep the checked midpoint in the range"],
    },
  ],
};

function key(name: string): never {
  return { name, ctrl: false, meta: false } as never;
}

function screen(
  renderer: Awaited<ReturnType<typeof setupRenderer>>["renderer"],
  map: SkillMap,
): { view: ConceptMapRenderable; chosen: string[] } {
  const chosen: string[] = [];
  const view = new ConceptMapRenderable(
    renderer,
    map,
    () => chosen.push("continue"),
    () => chosen.push("quit"),
  );
  renderer.root.add(view);
  return { view, chosen };
}

describe("the skill map screen", () => {
  test("paints overall, levels, due cards and misconceptions; enter continues", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 16);
    const { view, chosen } = screen(renderer, MAP);
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("TUItor  │  Binary search");
    expect(frame).toContain("━━━━──────  38%  of the way to level 4");
    expect(frame).toMatch(/rule out half\s+━━━── 3\/5 {2}2 due/);
    expect(frame).toMatch(/lo and hi updates\s+━━─── 2\?/);
    expect(frame).toContain("you keep the checked midpoint in the range");
    expect(frame).toContain("3  apply it to a new case");
    view.onKeyDown?.(key("return"));
    expect(chosen).toEqual(["continue"]);
  });

  test("a complete course says so; q quits", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 16);
    const { view, chosen } = screen(renderer, { ...MAP, phase: "done", overall: 1 });
    await renderOnce();
    expect(captureCharFrame()).toContain("━━━━━━━━━━ 100%  complete");
    view.onKeyDown?.(key("q"));
    expect(chosen).toEqual(["quit"]);
  });
});
