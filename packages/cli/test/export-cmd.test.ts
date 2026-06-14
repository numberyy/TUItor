import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runExport } from "../src/index";

// `tuitor export anki [track]` end-to-end over a real daemon socket (runExport is the only non-trivial
// CLI wiring — the route param, the file write, the printed count). The load-bearing assertion: a real
// `track:<slug>` id passed RAW resolves and exports its cards — the regression guard for the bug where
// runExport re-slugged the arg (slugTrack("track:rust") -> "track:track-rust") and silently exported
// nothing while reporting success.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-exp-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const TRACK = "track:rust-ownership";

async function seed(conn: Conn): Promise<void> {
  const S = "exp-sess";
  let n = 0;
  const send = (method: string, params: Record<string, unknown>) =>
    call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller: "renderer",
      method,
      params,
      context: { nowMs: 1000, session: S },
    });
  await send("openTrack", { id: TRACK, topic: "Rust ownership", session: S });
  await send("openSession", { id: S, track: TRACK });
  await send("upsertConcept", {
    id: "c1",
    label: "borrow checker",
    track: TRACK,
    prereqs: [],
    session: S,
  });
  await send("openActivity", { id: "a1", session: S, kind: "quiz" });
  await send("propose", {
    proposal: {
      id: "i1",
      graderType: "self_asserted",
      prompt: "What is a move?",
      body: { format: "flashcard", back: "ownership transfers" },
      hints: [
        { level: 1, text: "h1" },
        { level: 2, text: "h2" },
        { level: 3, text: "h3" },
      ],
      artifactRef: { artifact: "prefab", name: "flashcard", props: {} },
      conceptLinks: ["c1"],
      activityId: "a1",
    },
    session: S,
  });
  await send("ratify", { item: "i1", verdict: "kept" });
  await send("schedule", { item: "i1" });
}

describe("tuitor export anki [track] — the command end to end (v0.4 ecosystem bridge)", () => {
  test("a real track: id passed RAW exports its scheduled cards to the named file", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = join(dir, "cards.txt");
    const printed: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (s: string | Uint8Array) => {
      printed.push(String(s));
      return true;
    };
    try {
      await runExport(TRACK, out, env);
    } finally {
      process.stdout.write = orig;
    }

    // NON-EMPTY proves the raw track id resolved (re-slugging it would have matched no Track).
    expect(readFileSync(out, "utf8")).toBe("What is a move?\townership transfers\tborrow_checker");
    expect(printed.join("")).toContain("exported 1 cards (skipped 0)");
  });
});
