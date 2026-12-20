import { afterEach, describe, expect, test } from "bun:test";
import type { TrackSummary } from "@tuitor/schemas";
import { DashboardRenderable, runDashboard } from "../src/dashboard";
import { setupRenderer } from "./helpers";

// The home screen: bare `tuitor` lists the courses, newest first, with how far the levels are toward
// the target and the due cards; the learner arrows to a course and presses enter to continue it. These
// drive the real onKeyDown handler.

const TRACKS: TrackSummary[] = [
  { id: "track:rust-ownership", topic: "Rust ownership", overall: 0.6, complete: false, due: 2 },
  { id: "track:rust-testing", topic: "Rust testing", complete: false, due: 0 },
  { id: "track:linux", topic: "Linux basics", overall: 1, complete: true, due: 1 },
];

function key(name: string): never {
  return { name, ctrl: false, meta: false } as never;
}

const disposers: (() => void)[] = [];
afterEach(() => {
  for (const d of disposers.splice(0)) d();
});

async function dashboard(tracks: TrackSummary[], width = 90, height = 16) {
  const setup = await setupRenderer(width, height);
  disposers.push(() => setup.renderer.destroy());
  const dash = new DashboardRenderable(
    setup.renderer,
    tracks,
    () => {},
    () => {},
  );
  setup.renderer.root.add(dash);
  const frame = async () => {
    await setup.renderOnce();
    return setup.captureCharFrame();
  };
  return { dash, frame, renderer: setup.renderer };
}

describe("the home screen lists the courses", () => {
  test("a long list windows around the cursor with a 'more' indicator", async () => {
    const many = Array.from({ length: 14 }, (_, n) => ({
      id: `track:t${n}`,
      topic: `Track number ${n}`,
      overall: 0.5,
      complete: false,
      due: 0,
    }));
    const { dash, frame, renderer } = await dashboard(many, 80, 14);
    await frame();
    for (let n = 0; n < 12; n++) dash.onKeyDown?.(key("down"));
    const f = await frame();
    expect(f).toContain("Track number 12");
    expect(f).toContain("more");
    expect(f).not.toContain("Track number 0 ");
    expect(f).toContain("↑↓ move   enter continue   q quit");
    renderer.resize(80, 24);
    const tall = await frame();
    expect(tall).toContain("Track number 0 ");
    expect(tall).not.toContain("more");
  });
});

test("a destroyed renderer (the terminal window closed) ends the screen with no choice", async () => {
  const { renderer } = await setupRenderer();
  const picked = runDashboard(renderer, TRACKS);
  renderer.destroy();
  expect(await picked).toBeUndefined();
});
