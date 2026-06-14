import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { type Item, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runExportJson } from "../src/index";

// `tuitor export json [track]` end-to-end over a real daemon socket (P1-9). The pure toJsonl serializer
// is unit-tested (export-json.test.ts); this is the missing COMMAND-GLUE coverage the audit named — the
// route call (exportState), the JSONL file write, and the printed record count. Mirrors export-cmd.test.ts
// (the anki bridge's command test): same seed shape, same raw-track-id regression posture.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-expjson-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const TRACK = "track:rust-ownership";

async function seed(conn: Conn): Promise<void> {
  const S = "exp-json-sess";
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

describe("tuitor export json [track] — the command end to end (v0.5 DATA-OWNERSHIP)", () => {
  test("a real track: id passed RAW exports its durable state as JSONL to the named file", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    disconnect(conn);

    const out = join(dir, "backup.jsonl");
    const printed: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    (process.stdout.write as unknown) = (s: string | Uint8Array) => {
      printed.push(String(s));
      return true;
    };
    try {
      await runExportJson(TRACK, out, env);
    } finally {
      process.stdout.write = orig;
    }

    // Each line is a kind-tagged JSON record; a non-empty backup proves the raw track id resolved
    // (re-slugging it would have matched no Track and exported nothing — the same regression export
    // anki guards). The seed produces a track, a concept, and one scheduled item at minimum.
    const lines = readFileSync(out, "utf8").trim().split("\n");
    const kinds = lines.map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(kinds).toContain("track");
    expect(kinds).toContain("concept");
    expect(kinds).toContain("item");
    // The item row round-trips the full Item record (toJsonl nests it under `item`).
    const itemLine = lines.find((l) => (JSON.parse(l) as { kind: string }).kind === "item");
    const item = (JSON.parse(itemLine ?? "{}") as { item: Item }).item;
    expect(item.id).toBe("i1");
    expect(item.body.format).toBe("flashcard");
    // The printed summary counts the records it wrote.
    expect(printed.join("")).toMatch(/exported \d+ records to/);
  });
});
