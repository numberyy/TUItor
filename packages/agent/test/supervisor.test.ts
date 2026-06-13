import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BackoffPolicy, superviseAgent } from "../src/index";

// The supervisor's crash-loop policy: a child that crashes on startup every time must back off
// (bounded exponential) and, after a ceiling of consecutive rapid crashes, give up loudly —
// never busy-loop the CPU or spawn processes unboundedly. Timing rides injected seams (a fake
// clock + a recording delay fn) so the test drives backoff with zero ambient sleeps. The child
// is made to crash deterministically by omitting TUITOR_AGENT_SCRIPT (the scripted adapter's
// buildPort throws at startup), so proc.exited resolves near-instantly on every spawn.

function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "tuitor-sup-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("agent supervisor backoff and crash-loop ceiling", () => {
  test("a child that crashes on startup backs off, then gives up loudly at the ceiling", async () => {
    const { dir, cleanup } = tempDir();
    // A frozen clock keeps every crash "rapid" (lifetime 0 < healthyMs), so the streak grows
    // monotonically toward the ceiling instead of resetting.
    const now = () => 1000;
    const delays: number[] = [];
    const delay = (ms: number): Promise<void> => {
      delays.push(ms);
      return Promise.resolve();
    };
    const giveUps: number[] = [];
    const backoff: BackoffPolicy = { baseMs: 10, maxMs: 80, ceiling: 4, healthyMs: 2000 };

    const sup = superviseAgent({
      socket: join(dir, "nope.sock"),
      session: "s",
      adapter: "scripted",
      // No scriptPath → the child throws "requires TUITOR_AGENT_SCRIPT" at startup and exits.
      backoff,
      now,
      delay,
      onGiveUp: (attempts) => giveUps.push(attempts),
    });

    // Wait for the supervisor to exhaust the ceiling and give up (driven by real child exits,
    // but with backoff sleeps faked to resolve instantly).
    for (let i = 0; i < 400 && !sup.gaveUp(); i++) await Bun.sleep(25);

    expect(sup.gaveUp()).toBe(true);
    // streak counts consecutive rapid crashes; the crash that pushes it past ceiling=4 gives
    // up. Spawns 1..5 run (streak 1..5), and the 5th exit (streak 5 > 4) is the give-up.
    expect(sup.spawns()).toBe(5);
    expect(giveUps).toEqual([5]);
    // Backoff applied between rapid respawns, growing exponentially (capped at maxMs=80):
    // streak 1 respawns with no delay; streak 2 waits base(10), streak 3 → 20, streak 4 → 40.
    expect(delays).toEqual([10, 20, 40]);
    // After giving up there is no live child.
    expect(sup.pid()).toBeNull();

    await sup.stop();
    cleanup();
  }, 20_000);
});
