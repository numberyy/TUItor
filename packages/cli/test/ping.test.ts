import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths, runDaemon } from "@tuitor/daemon";
import { HandshakeRefusal, PROTOCOL_VERSION } from "@tuitor/schemas";
import { listen, type Socket } from "bun";
import { call, connectOrSpawn, disconnect } from "../src/client";
import { reapDaemonsForDataDir } from "./daemon-reap";

// `tuitor ping` end-to-end as a subprocess (the real command surface), and the client-side
// handshake-refusal path against a stub daemon that answers with a version mismatch.

let dir: string;
let env: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-ping-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
});

afterEach(async () => {
  // Reap every daemon bound to this data dir (not just the pid file's one), so a leaked binder
  // never survives teardown (ORCH-1).
  await reapDaemonsForDataDir(dir);
  rmSync(dir, { recursive: true, force: true });
});

describe("tuitor ping", () => {
  test("the ping command auto-spawns the daemon and reports ok", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", new URL("../src/index.ts", import.meta.url).pathname, "ping"],
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    const code = await proc.exited;
    expect(code).toBe(0);
    expect(out).toContain(`tuitord ok (v${PROTOCOL_VERSION})`);
  });

  test("an unknown command exits non-zero with usage", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", new URL("../src/index.ts", import.meta.url).pathname, "frobnicate"],
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const err = await new Response(proc.stderr).text();
    const code = await proc.exited;
    expect(code).toBe(2);
    expect(err).toContain("usage");
  });

  test("--version prints the package version (read at runtime, never drifts)", async () => {
    const proc = Bun.spawn({
      cmd: ["bun", new URL("../src/index.ts", import.meta.url).pathname, "--version"],
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    // The literal version this package declares — proves --version reads its own package.json.
    const pkg = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
      version: string;
    };
    expect(out.trim()).toBe(`tuitor v${pkg.version}`);
  });
});

describe("client handshake refusal", () => {
  test("connecting to a daemon that refuses the handshake throws with the reason", async () => {
    // Stand up a stub at the real socket path that answers any Hello with a version-mismatch
    // refusal — the client must surface it as a thrown error, never hang or accept silently.
    const { socketPath, runtimeDir } = resolvePaths(env);
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const refusal = HandshakeRefusal.parse({
      kind: "handshake_refusal",
      protocolVersion: PROTOCOL_VERSION,
      refusal: {
        refused: "protocol version",
        reason: "daemon speaks v999",
        permitted: [],
      },
    });
    const listener = listen<undefined>({
      unix: socketPath,
      socket: {
        open() {},
        data(socket: Socket<undefined>) {
          // First (and only) frame from the client is the Hello; refuse it.
          socket.write(`${JSON.stringify(refusal)}\n`);
          socket.end();
        },
      },
    });
    chmodSync(socketPath, 0o600);

    // probeLive will see a live socket, so connectOrSpawn connects without spawning; the
    // handshake then refuses.
    await expect(connectOrSpawn(env)).rejects.toThrow(/handshake refused/);
    listener.stop(true);
    rmSync(socketPath, { force: true });
  });

  test("a call after the daemon dies rejects loudly instead of hanging forever", async () => {
    // Stand up a real daemon, connect, then stop it mid-flight. Without close/error handlers
    // the awaited reply would never settle and `tuitor` would hang; it must reject instead.
    const daemon = await runDaemon(env);
    const conn = await connectOrSpawn(env);
    await daemon.stop();
    await expect(
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: "after-death",
        caller: "renderer",
        method: "mayReveal",
        params: { item: "x" },
        context: { nowMs: 0 },
      }),
    ).rejects.toThrow(/connection lost/);
    disconnect(conn);
  });
});
