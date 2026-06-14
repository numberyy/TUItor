import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BackoffPolicy, supervise, superviseAgent } from "../src/index";

// The supervisor's crash-loop policy: a child that crashes on startup every time must back off
// (bounded exponential) and, after a ceiling of consecutive rapid crashes, give up loudly —
// never busy-loop the CPU or spawn processes unboundedly. Timing rides injected seams (a fake
// clock + a recording delay fn) so the test drives backoff with zero ambient sleeps. The child
// is made to crash deterministically by pointing at a nonexistent socket, so connectAgent fails
// at startup (the shared run path connects before building the port), and proc.exited resolves
// near-instantly on every spawn.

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

describe("supervisor stop() — SIGTERM-ignored child escalates to SIGKILL", () => {
  const TRAP = join(import.meta.dir, "fixtures", "trap-sigterm.ts");

  test("a child that traps SIGTERM is SIGKILLed after the grace, and stop() completes", async () => {
    // Spawn the trap-script child directly through supervise() with a trap entrypoint (the agent
    // and judge entrypoints can't be made to ignore SIGTERM on demand). Real backoff defaults; we
    // never crash, so respawn never fires before stop().
    const sup = supervise(
      // A SHORT but honest grace: stop() SIGTERMs, waits stopGraceMs, then SIGKILLs. 300ms is well
      // past the child's boot + trap-install (the trap is installed synchronously at startup) yet
      // far under the test timeout. The earlier flaky-test lesson was about racing real process
      // lifecycle with too-tight margins — this margin races nothing: SIGKILL is uncatchable, so
      // the escalation ALWAYS completes; the only timing question is whether the trap is installed
      // before our SIGTERM, which the readiness wait below guarantees.
      { label: "trap-test", stopGraceMs: 300 },
      { entrypoint: TRAP, env: process.env as Record<string, string> },
    );

    // Wait until the child is up (pid assigned) and give it a beat to install its SIGTERM trap
    // before we try to stop it — otherwise an early SIGTERM could land before the handler exists
    // and the child would exit gracefully, not exercising the SIGKILL path.
    for (let i = 0; i < 200 && sup.pid() === null; i++) await Bun.sleep(10);
    const pid = sup.pid();
    expect(pid).not.toBeNull();
    await Bun.sleep(250);

    const before = Date.now();
    // If escalation were broken, stop() would hang forever (the trap child never dies on SIGTERM)
    // and this would hit the test timeout. It returns only because SIGKILL fired (stop() awaits
    // proc.exited after the SIGKILL).
    await sup.stop();
    const elapsed = Date.now() - before;

    // stop() waited at least the grace before escalating — proving it tried SIGTERM first, then
    // escalated, not an immediate SIGKILL.
    expect(elapsed).toBeGreaterThanOrEqual(250);
    // The OS-level process is genuinely gone: kill(pid, 0) probes existence and throws ESRCH when
    // the pid no longer maps to a live process. (sup.pid() still reports the last pid — stop()
    // does not null it — so we probe the kernel directly, the load-bearing fact.)
    expect(() => process.kill(pid as number, 0)).toThrow();
  }, 20_000);
});
