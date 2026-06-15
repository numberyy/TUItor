import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchResponse, PROTOCOL_VERSION } from "@tuitor/schemas";
import { type InstallCaller, runExtensions, runInstall } from "../src/install";

// `tuitor install <dir>` + `tuitor extensions --list` (roadmap 06 "The installed rung"; ADR-0014/0019/
// 0021). Zero-token: the ceremony drives an in-process Dispatch behind its injected caller seam — no
// socket, no TTY. These prove it shows the manifest + import scan for the load-bearing human review,
// installs ONLY on the human's "yes", and that the install ledger then lists the extension. The fixture
// is the real out-of-repo reference extension (the v1.0 exit-criterion example), so this exercises the
// documented CLI path end to end.

const EXT_DIR = join(import.meta.dir, "..", "..", "..", "examples", "external-extension");

function setup() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  let n = 0;
  const send = (method: string, params: Record<string, unknown>): Promise<DispatchResponse> =>
    Promise.resolve(
      d.handle({
        protocolVersion: PROTOCOL_VERSION,
        callId: `install-test-${n++}`,
        caller: "renderer",
        method,
        params,
        context: { nowMs: 1 },
      }),
    );
  const caller = async () => ({ send: send as InstallCaller, close: () => {} });
  return { caller };
}

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

describe("tuitor install", () => {
  test("shows the manifest + import scan and installs on the human's yes", async () => {
    const { caller } = setup();
    const sink = io();
    await runInstall(EXT_DIR, {}, { caller, io: sink.io, confirm: async () => true });
    const shown = sink.out.join("");
    // The review payload showed the manifest summary + the (clean) import scan before asking.
    expect(shown).toContain("install review — external-extension@1.0.0");
    expect(shown).toContain("contributes:");
    expect(shown).toContain("import scan: clean");
    expect(shown).toContain("installed external-extension@1.0.0.");
  });

  test("a declined review does NOT install (the install is the human's act)", async () => {
    const { caller } = setup();
    const sink = io();
    await runInstall(EXT_DIR, {}, { caller, io: sink.io, confirm: async () => false });
    expect(sink.out.join("")).toContain("not installed.");
    // The ledger is empty — nothing was persisted.
    const list = io();
    await runExtensions(["--list"], {}, { caller, io: list.io });
    expect(list.out.join("")).toContain("no extensions installed");
  });

  test("a missing extension dir is reported, never installed", async () => {
    const { caller } = setup();
    const sink = io();
    await runInstall(
      "/nonexistent/extension/dir",
      {},
      { caller, io: sink.io, confirm: async () => true },
    );
    expect(sink.err.join("")).toContain("cannot install");
  });
});

describe("tuitor extensions --list", () => {
  test("lists an installed extension from the ledger", async () => {
    const { caller } = setup();
    await runInstall(EXT_DIR, {}, { caller, io: io().io, confirm: async () => true });
    const sink = io();
    await runExtensions(["--list"], {}, { caller, io: sink.io });
    const shown = sink.out.join("");
    expect(shown).toContain("installed extensions (1)");
    expect(shown).toContain("external-extension@1.0.0");
  });

  test("an empty ledger reports nothing installed", async () => {
    const { caller } = setup();
    const sink = io();
    await runExtensions(["--list"], {}, { caller, io: sink.io });
    expect(sink.out.join("")).toContain("no extensions installed");
  });

  test("an unknown subcommand is a usage error", async () => {
    const { caller } = setup();
    const sink = io();
    await runExtensions(["frobnicate"], {}, { caller, io: sink.io });
    expect(sink.err.join("")).toContain("usage: tuitor extensions --list");
  });
});
