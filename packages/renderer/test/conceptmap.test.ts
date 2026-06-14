import { describe, expect, test } from "bun:test";
import { type ConceptGraphView, ConceptMapRenderable } from "../src/conceptmap";
import { setupRenderer } from "./helpers";

// The open learner model screen (D-9; v0.4): `tuitor model` paints every Concept in a Track with a
// mastery bar, its decay numbers, prereq labels, and the Track's misconception tags; the learner arrows
// to a Concept and presses enter to focus a session on it. These drive the real onKeyDown handler.

const VIEW: ConceptGraphView = {
  track: "track:rust-ownership",
  concepts: [
    {
      id: "c1",
      label: "Borrowing",
      mastery: 0.6,
      stability: 4.2,
      dropInDays: 3.4,
      prereqs: [],
    },
    {
      id: "c2",
      label: "Lifetimes",
      mastery: undefined,
      stability: undefined,
      dropInDays: undefined,
      prereqs: ["Borrowing"],
    },
  ],
  misconceptions: [
    { label: "borrow-after-move", description: "thinks a moved value is still usable" },
  ],
};

function key(name: string): never {
  return { name, ctrl: false, meta: false } as never;
}

describe("the open learner model screen renders Concepts and focuses one on enter", () => {
  test("the frame shows labels + mastery + decay + prereqs + misconceptions; arrow-down then enter selects the next Concept by ID", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 20);
    let selected: string | undefined;
    let quit = false;
    const map = new ConceptMapRenderable(
      renderer,
      VIEW,
      (conceptId) => {
        selected = conceptId;
      },
      () => {
        quit = true;
      },
    );
    renderer.root.add(map);
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Borrowing");
    expect(frame).toContain("Lifetimes");
    expect(frame).toContain("60%"); // mastery bar headline on the attempted Concept
    expect(frame).toContain("S=4.2"); // decay line: stability of the fragile card
    expect(frame).toContain("drops in 3.4d");
    expect(frame).toContain("needs: Borrowing"); // prereq resolved to a LABEL
    expect(frame).toContain("borrow-after-move"); // misconception tag

    // The first row is selected by default; arrow-down moves to the second, enter selects it by ID
    // (the CLI resolves the id → its label for the seed, and its provenance for the taint check).
    map.onKeyDown?.(key("down"));
    map.onKeyDown?.(key("return"));
    expect(selected).toBe("c2");
    expect(quit).toBe(false);
  });

  test("a long Track windows the Concept list: paging past the fold keeps the selected Concept on screen, the 'Watch for' block still trails", async () => {
    // Many Concepts (each up to 3 lines) so the list overflows; the misconceptions block must still
    // render after the windowed list, and the selected Concept must stay painted past the fold.
    const longView: ConceptGraphView = {
      track: "track:big",
      concepts: Array.from({ length: 14 }, (_, n) => ({
        id: `cc${n}`,
        label: `Concept number ${n}`,
        mastery: 0.5,
        stability: undefined,
        dropInDays: undefined,
        prereqs: [],
      })),
      misconceptions: [{ label: "watch-tag", description: "a trailing misconception" }],
    };
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(90, 24);
    const map = new ConceptMapRenderable(
      renderer,
      longView,
      () => {},
      () => {},
    );
    renderer.root.add(map);
    await renderOnce();

    for (let n = 0; n < 12; n++) map.onKeyDown?.(key("down"));
    await renderOnce();
    const frame = captureCharFrame();
    expect(frame).toContain("Concept number 12"); // the selected Concept, far below the first page
    expect(frame).toContain("more"); // an overflow indicator shows hidden Concepts
    expect(frame).toContain("watch-tag"); // the "Watch for" block still trails the windowed list
    expect(frame).not.toContain("Concept number 0"); // the top Concepts scrolled out
  });

  test("q quits without selecting", async () => {
    const { renderer } = await setupRenderer(80, 14);
    let selected: string | undefined;
    let quit = false;
    const map = new ConceptMapRenderable(
      renderer,
      VIEW,
      (conceptId) => {
        selected = conceptId;
      },
      () => {
        quit = true;
      },
    );
    map.onKeyDown?.(key("q"));
    expect(quit).toBe(true);
    expect(selected).toBeUndefined();
  });

  test("an empty graph paints the start one-liner and quits on enter, never a crash", async () => {
    const { renderer, renderOnce, captureCharFrame } = await setupRenderer(80, 12);
    let quit = false;
    const map = new ConceptMapRenderable(
      renderer,
      { track: "track:empty", concepts: [], misconceptions: [] },
      () => {},
      () => {
        quit = true;
      },
    );
    renderer.root.add(map);
    await renderOnce();
    expect(captureCharFrame()).toContain("Nothing mapped yet");
    map.onKeyDown?.(key("return"));
    expect(quit).toBe(true);
  });
});
