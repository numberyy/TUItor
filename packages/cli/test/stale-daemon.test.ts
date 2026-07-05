import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestSourceMtimeMs, staleDaemon } from "../src/client";

// The stale-daemon-after-upgrade trap (live finding): tuitord persists across CLI runs, so after
// an upgrade the old process silently serves pre-upgrade behavior — a lesson replayed a long-fixed
// refusal loop against a day-old daemon with no visible signal. The client now compares the
// daemon's Welcome.startedAtMs against the newest mtime of the sources the daemon runs and warns.
// These pin the two exported pieces; the wiring (stderr on connect) is a thin composition of them.

test("staleDaemon: started before the newest source change is stale; at or after is not", () => {
  expect(staleDaemon(1_000, 2_000)).toBe(true); // day-old daemon, fresh pull → warn
  expect(staleDaemon(2_000, 1_000)).toBe(false); // just-spawned daemon on older sources → fine
  // Equal is NOT stale: a daemon spawned the same millisecond the tree was written must not warn.
  expect(staleDaemon(2_000, 2_000)).toBe(false);
});

test("newestSourceMtimeMs: newest .ts wins, non-.ts ignored, missing dirs contribute nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "tuitor-stale-"));
  const nested = join(dir, "nested");
  mkdirSync(nested);
  const old = join(dir, "old.ts");
  const fresh = join(nested, "fresh.ts");
  const decoy = join(dir, "newest-but-not-source.md");
  writeFileSync(old, "export {};\n");
  writeFileSync(fresh, "export {};\n");
  writeFileSync(decoy, "notes\n");
  // Pin mtimes explicitly so the assertion is exact, not filesystem-timing dependent.
  utimesSync(old, new Date(1_000_000), new Date(1_000_000));
  utimesSync(fresh, new Date(2_000_000), new Date(2_000_000));
  utimesSync(decoy, new Date(3_000_000), new Date(3_000_000));
  const newest = newestSourceMtimeMs([dir, join(dir, "does-not-exist")]);
  expect(newest).toBe(2_000_000); // fresh.ts (a Date arg to utimes is used as-is; mtimeMs in ms)
  // A future packaged install ships no sources: "cannot tell" must be 0 (never a false warning).
  expect(newestSourceMtimeMs([join(dir, "also-missing")])).toBe(0);
});
