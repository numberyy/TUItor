import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonRunHandle, runDaemon } from "@tuitor/daemon";
import type { DispatchResponse } from "@tuitor/schemas";
import { PROTOCOL_VERSION } from "@tuitor/schemas";
import { type Conn, call, connectOrSpawn, disconnect } from "../src/client";
import { applyIngestTrust, decideTrust, runTrust } from "../src/trust";

// `tuitor trust --list` / `tuitor trust --forget <path>` and the pure entry-trust decision (ADR-0027
// slice 3). The list/forget commands round-trip over a real daemon socket so the persisted always-trust
// table (honored next session) is exercised end to end; decideTrust pins the entry logic without a TTY.

describe("decideTrust (the entry-trust decision)", () => {
  test("default is RESTRICTED — no flag, no choice, not already trusted", () => {
    expect(decideTrust({ alreadyTrusted: false, trustFlag: false, choice: "restricted" })).toEqual({
      restrict: true,
      persist: false,
    });
  });
  test("--trust opens Trusted and persists the source", () => {
    expect(decideTrust({ alreadyTrusted: false, trustFlag: true, choice: "restricted" })).toEqual({
      restrict: false,
      persist: true,
    });
  });
  test('choice "always" opens Trusted and persists', () => {
    expect(decideTrust({ alreadyTrusted: false, trustFlag: false, choice: "always" })).toEqual({
      restrict: false,
      persist: true,
    });
  });
  test('choice "trust" opens Trusted this session only (no persist)', () => {
    expect(decideTrust({ alreadyTrusted: false, trustFlag: false, choice: "trust" })).toEqual({
      restrict: false,
      persist: false,
    });
  });
  test("an already-trusted source opens Trusted, no restriction, no re-persist", () => {
    expect(decideTrust({ alreadyTrusted: true, trustFlag: false, choice: "restricted" })).toEqual({
      restrict: false,
      persist: false,
    });
  });
});

describe("tuitor trust --list / --forget — end to end over the daemon", () => {
  let daemon: DaemonRunHandle;
  let env: Record<string, string | undefined>;
  let dir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-trust-"));
    env = { ...process.env, TUITOR_DATA_DIR: dir };
    daemon = await runDaemon(env);
  });
  afterEach(async () => {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  function captureOut() {
    const lines: string[] = [];
    return { io: { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) }, lines };
  }

  // Seed the persisted always-trust table over the socket (the renderer-only route the CLI's
  // learn --trust uses), so the management commands run against real persisted rows.
  async function trust(path: string): Promise<void> {
    const conn: Conn = await connectOrSpawn(env);
    await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: `seed-trust-${path}`,
      caller: "renderer",
      method: "trustSource",
      params: { path },
      context: { nowMs: Date.now() },
    });
    disconnect(conn);
  }

  test("--list with nothing trusted prints the empty hint", async () => {
    const cap = captureOut();
    await runTrust(["--list"], env, { io: cap.io });
    expect(cap.lines.join("")).toContain("No always-trusted sources");
  });

  test("--list prints every persisted source", async () => {
    await trust("/home/me/notes.md");
    await trust("/home/me/cheatsheet.txt");
    const cap = captureOut();
    await runTrust(["--list"], env, { io: cap.io });
    const out = cap.lines.join("");
    expect(out).toContain("/home/me/notes.md");
    expect(out).toContain("/home/me/cheatsheet.txt");
  });

  test("--forget removes a source and reports it; a stray path reports it was not listed", async () => {
    await trust("/home/me/gone.md");
    const cap1 = captureOut();
    await runTrust(["--forget", "/home/me/gone.md"], env, { io: cap1.io });
    expect(cap1.lines.join("")).toContain("forgot /home/me/gone.md");

    // It is gone from the list now.
    const cap2 = captureOut();
    await runTrust(["--list"], env, { io: cap2.io });
    expect(cap2.lines.join("")).toContain("No always-trusted sources");

    // Forgetting something never trusted is a clean one-liner.
    const cap3 = captureOut();
    await runTrust(["--forget", "/never.md"], env, { io: cap3.io });
    expect(cap3.lines.join("")).toContain("was not on the trusted list");
  });

  // The ingest-trust wiring runLearn drives, exercised over the daemon with no renderer/agent. A
  // small send() seam stands in for socketCaller (same shape), and the session is opened first so
  // restrictSession's flag reads back.
  function send(
    conn: Conn,
  ): (m: string, p: Record<string, unknown>, n: number) => Promise<DispatchResponse> {
    let i = 0;
    return (method, params, nowMs) =>
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `ingest-${i++}`,
        caller: "renderer",
        method,
        params,
        context: { nowMs, session: "ingest-sess" },
      });
  }
  async function openSession(conn: Conn): Promise<void> {
    const s = send(conn);
    await s("openTrack", { id: "t", topic: "Notes", session: "ingest-sess" }, 1);
    await s("openSession", { id: "ingest-sess", track: "t", session: "ingest-sess" }, 2);
  }

  // A fresh generated component the agent tries to mount, used to PROVE a session is Restricted: a
  // Restricted session Refuses a fresh quarantined T3 at mount (the load-bearing consequence).
  async function mountRefused(conn: Conn): Promise<boolean> {
    const res = await call(conn, {
      protocolVersion: PROTOCOL_VERSION,
      callId: "probe-mount",
      caller: "agent",
      method: "mount",
      params: {
        handle: "h",
        artifact: {
          kind: "generated_component",
          name: "viz",
          version: "1.0.0",
          source: "export default () => null;",
        },
      },
      context: { nowMs: 50, session: "ingest-sess" },
    });
    return res.result.outcome === "refusal";
  }

  test("a fresh ingest with no flag/prompt RESTRICTS the session (default), so a fresh T3 is Refused", async () => {
    const conn = await connectOrSpawn(env);
    await openSession(conn);
    const r = await applyIngestTrust(
      { send: send(conn) },
      "ingest-sess",
      { path: "/home/me/fresh.md", filename: "fresh.md" },
      { ask: async () => "restricted" as const },
      () => 10,
    );
    expect(r.restricted).toBe(true);
    // The consequence is real: the now-Restricted session refuses a fresh quarantined component.
    expect(await mountRefused(conn)).toBe(true);
    disconnect(conn);
  });

  test("--trust opens Trusted, so a fresh T3 mounts without a review pane", async () => {
    const conn = await connectOrSpawn(env);
    await openSession(conn);
    await applyIngestTrust(
      { send: send(conn) },
      "ingest-sess",
      { path: "/home/me/ok.md", filename: "ok.md" },
      { trust: true },
      () => 10,
    );
    // Trusted: the same fresh component is NOT refused (a clean session mounts T3 normally).
    expect(await mountRefused(conn)).toBe(false);
    disconnect(conn);
  });

  test("--trust opens Trusted (no restriction) AND persists the source for next session", async () => {
    const conn = await connectOrSpawn(env);
    await openSession(conn);
    const r = await applyIngestTrust(
      { send: send(conn) },
      "ingest-sess",
      { path: "/home/me/vouched.md", filename: "vouched.md" },
      { trust: true },
      () => 10,
    );
    expect(r.restricted).toBe(false);
    disconnect(conn);
    // Persisted: it shows up in `tuitor trust --list` next session.
    const cap = captureOut();
    await runTrust(["--list"], env, { io: cap.io });
    expect(cap.lines.join("")).toContain("/home/me/vouched.md");
  });

  test("an already-trusted source opens Trusted with NO prompt (the remembered decision is honored)", async () => {
    await trust("/home/me/known.md");
    const conn = await connectOrSpawn(env);
    await openSession(conn);
    let asked = false;
    const r = await applyIngestTrust(
      { send: send(conn) },
      "ingest-sess",
      { path: "/home/me/known.md", filename: "known.md" },
      {
        ask: async () => {
          asked = true;
          return "restricted" as const;
        },
      },
      () => 10,
    );
    disconnect(conn);
    expect(r.restricted).toBe(false);
    expect(asked).toBe(false);
  });
});
