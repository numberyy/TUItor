import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { runForget } from "../src/index";

// `tuitor forget "<topic>" --yes` over a real daemon socket: a name that is not exactly one course
// deletes nothing and lists the courses. A wrong match deletes data, and the courses journey cannot
// make two courses with one title.

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-forget-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});
afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

const TRACK = "track:rust-ownership";

// One course: a plan of four concepts and one tutor turn, in one sitting.
async function seed(conn: Conn): Promise<void> {
  const S = "forget-sess";
  let n = 0;
  const send = async (caller: "renderer" | "agent", method: string, params: object) => {
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-${n++}`,
      caller,
      method,
      params,
      context: { nowMs: 1000 + n, session: S },
    });
    expect(res.result.outcome).toBe("ok");
  };
  await send("renderer", "learnTrack", { track: TRACK, topic: "Rust ownership", session: S });
  await send("agent", "tutorTurn", {
    turn: 1,
    plan: ["move", "borrow", "clone", "drop"].map((id) => ({ id, label: id })),
    question: {
      concept: "move",
      targetLevel: 1,
      form: "recall",
      kind: "free",
      text: "What is a move?",
      rubric: ["states ownership transfer", "explains original binding is invalidated"],
      modelAnswer: "ownership transfers",
    },
  });
}

// Capture stdout while running an action, restoring the original writer afterward.
async function capture(action: () => Promise<void>): Promise<string> {
  const printed: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (s: string | Uint8Array) => {
    printed.push(String(s));
    return true;
  };
  try {
    await action();
  } finally {
    process.stdout.write = orig;
  }
  return printed.join("");
}

// Does the Track still exist? Asked via the home screen's list (no daemon import of internals).
async function trackExists(track: string): Promise<boolean> {
  const conn = await connectOrSpawn(env);
  const res = await call(conn, {
    protocolVersion: PROTOCOL_VERSION,
    callId: "exists",
    caller: "renderer",
    method: "tracks",
    params: {},
    context: { nowMs: 1000 },
  });
  disconnect(conn);
  if (res.result.outcome !== "ok") throw new Error("tracks failed");
  return (res.result.value as { id: string }[]).some((t) => t.id === track);
}

describe('tuitor forget "<topic>" [--yes] — the command end to end', () => {
  test("a near match, an unknown name and a title of two courses delete nothing", async () => {
    const conn = await connectOrSpawn(env);
    await seed(conn);
    const near = "rust ownership explained";
    const unknown =
      /^".*" is not the name of one course\. Your courses:\n {2}Rust ownership {2}\(track:rust-ownership\)$/;
    for (const name of [near, "chess"]) {
      await expect(runForget(name, true, env)).rejects.toThrow(unknown);
    }
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "twin",
      caller: "renderer",
      method: "learnTrack",
      params: { track: "track:twin", topic: "Rust ownership", session: "twin-sess" },
      context: { nowMs: 3000, session: "twin-sess" },
    });
    disconnect(conn);
    await expect(runForget("Rust ownership", true, env)).rejects.toThrow("(track:twin)");
    expect(await trackExists(TRACK)).toBe(true);
    await capture(() => runForget("track:twin", true, env));
    expect(await trackExists("track:twin")).toBe(false);
    expect(await trackExists(TRACK)).toBe(true);
  });
});
