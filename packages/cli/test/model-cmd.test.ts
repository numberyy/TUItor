import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runModel } from "../src/index";

// `tuitor model` empty states over a real daemon socket (live dogfood): with no track arg the command
// silently picked the NEWEST Track — often a freshly-abandoned prompt-Track with zero Concepts — and
// dead-ended on "Nothing mapped in track:… yet" while dozens of Concepts existed in OLDER Tracks (78
// on the owner's real db). The no-arg empty state must name the Tracks that DO have mapped Concepts;
// an EXPLICIT empty track keeps the plain one-liner (the learner asked about that Track specifically).
// Both empty paths return before any renderer is created, so these run with no terminal at all.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-model-cmd-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const MAPPED = "track:rust-ownership";
const EMPTY = "track:spinning-beyblade";

// Track A (older, one mapped Concept) then Track B (newer, empty) — so the no-arg default resolves to
// B (mostRecentTrack is global created_ms order) and its graph comes back empty while A holds the
// learner's real map. The exact dogfood shape, two Tracks instead of eighteen.
async function seed(conn: Conn): Promise<void> {
  let n = 0;
  const send = (method: string, params: Record<string, unknown>, nowMs: number, session: string) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller: "renderer",
      method,
      params,
      context: { nowMs, session },
    });
  await send("openTrack", { id: MAPPED, topic: "Rust ownership", session: "sA" }, 1000, "sA");
  await send("openSession", { id: "sA", track: MAPPED }, 1000, "sA");
  await send(
    "upsertConcept",
    { id: "c1", label: "borrow checker", track: MAPPED, prereqs: [], session: "sA" },
    1000,
    "sA",
  );
  await send(
    "openTrack",
    { id: EMPTY, topic: "ANIMATE A SPINNING BEYBLADE, T3 STYLE", session: "sB" },
    2000,
    "sB",
  );
  await send("openSession", { id: "sB", track: EMPTY }, 2000, "sB");
}

// The export-cmd.test.ts stdout capture: runModel prints its empty states straight to process.stdout,
// so the test swaps the write and restores it in finally.
async function captureModel(trackArg: string | undefined): Promise<string> {
  const printed: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  try {
    await runModel(trackArg, env);
  } finally {
    process.stdout.write = orig;
  }
  return printed.join("");
}

describe("tuitor model empty states (live dogfood: never dead-end while other Tracks have a map)", () => {
  test("no arg + an empty newest Track names the Tracks that DO have mapped concepts", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await captureModel(undefined);
    // The default pick is still named honestly (the learner should know which Track was tried)…
    expect(out).toContain(`Nothing mapped in ${EMPTY}`);
    // …but instead of the dead end, the mapped Track is listed by id + clean title + Concept count,
    // with the copy-paste next move.
    expect(out).toContain(MAPPED);
    expect(out).toContain("Rust ownership (1 concept(s))");
    expect(out).toContain("tuitor model <track>");
    expect(out).not.toContain("keep going to build it up");
  });

  test("an EXPLICIT empty track keeps the plain one-liner (no list — the learner asked for that Track)", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = await captureModel(EMPTY);
    expect(out).toContain(`Nothing mapped in ${EMPTY} yet — keep going to build it up.`);
    expect(out).not.toContain(MAPPED);
  });

  test("no arg + NO mapped concepts anywhere still prints the plain one-liner, never a crash", async () => {
    const conn = await connectOrSpawn(env);
    // Only the empty Track exists — subjectOverview finds no Track with Concepts, so the list branch
    // degrades to the original line.
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "seed-only-empty",
      caller: "renderer",
      method: "openTrack",
      params: { id: EMPTY, topic: "ANIMATE A SPINNING BEYBLADE, T3 STYLE", session: "sB" },
      context: { nowMs: 2000, session: "sB" },
    });
    disconnect(conn);

    const out = await captureModel(undefined);
    expect(out).toContain(`Nothing mapped in ${EMPTY} yet — keep going to build it up.`);
  });
});
