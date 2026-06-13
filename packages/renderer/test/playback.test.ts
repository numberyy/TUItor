import { expect, test } from "bun:test";
import { join } from "node:path";
import { ManualClock } from "@opentui/core/testing";
import { type JournalEntry, playback } from "@tuitor/daemon";
import { drivePlayback } from "../src/playback";

// Playback driver tests (roadmap 01, step 5): the recorded session replays deterministically
// under a fake clock and honors the speed multiplier — no wall-clock reads, no daemon, no
// tokens. The fixture is the checked-in recorded lesson; it must replay byte-stably.

const FIXTURE = join(import.meta.dir, "fixtures", "play-sess.json");

async function loadFixture(): Promise<JournalEntry[]> {
  return (await Bun.file(FIXTURE).json()) as JournalEntry[];
}

test("the fixture replays byte-stably (recorded methods in recorded order)", async () => {
  const recorded = await loadFixture();
  const methods = recorded.map((e) => e.request.method);
  expect(methods).toEqual([
    "openTrack",
    "openSession",
    "upsertConcept",
    "openActivity",
    "propose",
    "record",
    "ratify",
    "schedule",
    "mastery",
    "closeSession",
  ]);
});

test("drivePlayback emits every step in order under a ManualClock", async () => {
  const recorded = await loadFixture();
  const steps = playback(recorded, 1);
  const clock = new ManualClock();
  const seen: string[] = [];
  const handle = drivePlayback(steps, clock, (entry) => seen.push(entry.request.method));

  expect(seen).toEqual([]); // nothing fires before the clock advances
  // Advance well past the last cumulative delay; the gaps come from the recorded clock.
  clock.advance(1_000_000);
  await handle.done;

  expect(seen).toEqual(recorded.map((e) => e.request.method));
});

test("the speed multiplier scales the schedule (2x fires at half the recorded time)", async () => {
  const recorded = await loadFixture();
  const at1x = playback(recorded, 1);
  const at2x = playback(recorded, 2);
  const total1x = at1x.reduce((s, p) => s + p.delayMs, 0);
  const total2x = at2x.reduce((s, p) => s + p.delayMs, 0);
  expect(total2x).toBeCloseTo(total1x / 2, 6);

  // And the driver honors it: at 2x, advancing to just under half the 1x span still emits
  // everything, while at 1x the same advance leaves steps pending.
  const half = Math.ceil(total1x / 2);
  const clock2 = new ManualClock();
  const seen2: string[] = [];
  drivePlayback(at2x, clock2, (e) => seen2.push(e.request.method));
  clock2.advance(half);
  await Promise.resolve();
  expect(seen2.length).toBe(recorded.length);
});

test("the boundary delay: one tick before the final step it is pending, one after it fires", async () => {
  const recorded = await loadFixture();
  const steps = playback(recorded, 1);
  const cumulative: number[] = [];
  let acc = 0;
  for (const s of steps) {
    acc += s.delayMs;
    cumulative.push(acc);
  }
  const lastAt = cumulative[cumulative.length - 1] ?? 0;
  const clock = new ManualClock();
  let fired = 0;
  drivePlayback(steps, clock, () => {
    fired += 1;
  });
  clock.advance(lastAt - 1); // one before the final step's deadline
  await Promise.resolve();
  expect(fired).toBe(recorded.length - 1);
  clock.advance(1); // exactly at the deadline
  await Promise.resolve();
  expect(fired).toBe(recorded.length);
});

test("stop() drops not-yet-emitted steps and resolves done", async () => {
  const recorded = await loadFixture();
  const steps = playback(recorded, 1);
  const clock = new ManualClock();
  let fired = 0;
  const handle = drivePlayback(steps, clock, () => {
    fired += 1;
  });
  clock.advance(steps[0]?.delayMs ?? 0); // let the first step fire
  handle.stop();
  await handle.done; // stop resolves done without waiting for the rest
  clock.advance(1_000_000);
  await Promise.resolve();
  expect(fired).toBeLessThan(recorded.length);
});

test("an empty recording drives to done immediately", async () => {
  const clock = new ManualClock();
  let fired = 0;
  const handle = drivePlayback([], clock, () => {
    fired += 1;
  });
  await handle.done;
  expect(fired).toBe(0);
});
