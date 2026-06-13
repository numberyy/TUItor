import { describe, expect, test } from "bun:test";
import { type AgentBackoff, spawnAgent } from "../src/index";

// The daemon's local agent supervisor (ADR-0017, design §2): spawn the child, RESPAWN an
// unexpected exit under a capped exponential backoff, give up loudly at the crash-loop ceiling,
// KILL on stop. Timing rides injected seams (a fake clock + a recording delay fn) so the test
// drives backoff with zero ambient sleeps. The child is a trivial token-free command (`true`,
// which exits 0 at once) standing in for the real agent entry — a "crash" from the supervisor's
// view because no clean stop preceded it. No real agent, no terminal, no tokens.

describe("daemon agent supervisor — respawn + backoff", () => {
  test("an unexpectedly-exiting child is respawned, backs off, then gives up at the ceiling", async () => {
    // Frozen clock: every exit is "rapid" (lifetime 0 < healthyMs), so the streak climbs to the
    // ceiling instead of resetting.
    const now = () => 1000;
    const delays: number[] = [];
    const delay = (ms: number): Promise<void> => {
      delays.push(ms);
      return Promise.resolve();
    };
    const giveUps: number[] = [];
    const backoff: AgentBackoff = { baseMs: 10, maxMs: 80, ceiling: 4, healthyMs: 2000 };

    const handle = spawnAgent({
      socketPath: "/tmp/nope.sock",
      session: "s",
      dataDir: "/tmp/data",
      adapter: "scripted",
      cmd: ["true"], // exits 0 immediately, every time → a rapid crash loop
      backoff,
      now,
      delay,
      onGiveUp: (attempts) => giveUps.push(attempts),
    });

    for (let i = 0; i < 400 && !handle.gaveUp(); i++) await Bun.sleep(10);

    expect(handle.gaveUp()).toBe(true);
    // streak 1..5 across spawns 1..5; the 5th exit (streak 5 > ceiling 4) gives up.
    expect(handle.spawns()).toBe(5);
    expect(giveUps).toEqual([5]);
    // streak 1 respawns with no delay; streak 2 waits base(10), then 20, 40 (capped at maxMs=80).
    expect(delays).toEqual([10, 20, 40]);
    expect(handle.pid()).toBeNull();
    await handle.stop();
  }, 20_000);

  test("stop() before any crash is final: the supervisor never respawns after a clean stop", async () => {
    let spawns = 0;
    const handle = spawnAgent({
      socketPath: "/tmp/nope.sock",
      session: "s",
      dataDir: "/tmp/data",
      adapter: "scripted",
      // A child that stays up a beat so stop() catches it live (sleep 5s; stop kills it first).
      cmd: ["sleep", "5"],
      now: () => {
        spawns += 1;
        return 1000;
      },
    });
    // Let it spawn.
    for (let i = 0; i < 100 && handle.pid() === null; i++) await Bun.sleep(5);
    expect(handle.pid()).not.toBeNull();
    const spawnsBefore = handle.spawns();
    await handle.stop();
    // No respawn after a clean stop — the spawn count is frozen.
    await Bun.sleep(20);
    expect(handle.spawns()).toBe(spawnsBefore);
    void spawns;
  }, 20_000);
});
