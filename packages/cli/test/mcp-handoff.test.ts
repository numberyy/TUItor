import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type DaemonRunHandle, resolvePaths, runDaemon } from "@tuitor/daemon";
import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  type Hello,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { connect, type Socket } from "bun";
import {
  buildMcpServer,
  createLessonHandoff,
  getDueReviews,
  MCP_SURFACE,
  MCP_SURFACE_VERSION,
  type McpCaller,
} from "../src/mcp";

// create_lesson_handoff (MCP surface v2, EXPERIMENTAL) — the flagship "teach me what you just did"
// handoff (plans/04 §7, roadmap/04 v0.4 exit #2). Tool-level tests against a REAL daemon socket
// (runDaemon), the same rig mcp.test.ts uses: the handoff mints tainted Items in a well-titled Track,
// re-sends are idempotent, a re-handoff on the same title reuses the Track (never a near-duplicate),
// malformed payloads are refused at the SDK boundary before any Item is half-authored, and the
// appended tool leaves the four STABLE v1 tools byte-untouched (the additive-evolution guarantee,
// docs/STABILITY.md).

let daemon: DaemonRunHandle;
let env: Record<string, string | undefined>;
let dir: string;
let sockets: Socket<SockState>[] = [];

type SockState = { buffer: string; waiters: ((v: unknown) => void)[] };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-mcp-handoff-"));
  env = { ...process.env, TUITOR_DATA_DIR: dir };
  daemon = await runDaemon(env);
});

afterEach(async () => {
  for (const s of sockets) s.end();
  sockets = [];
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

// A raw socket client that handshakes and sends one envelope at a time (mirrors mcp.test.ts — the
// harness is local to each test file so the files stay independently runnable).
async function openClient(): Promise<{
  send: (req: DispatchRequest) => Promise<DispatchResponse>;
}> {
  const socketPath = resolvePaths(env).socketPath;
  const socket = await connect<SockState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = { buffer: "", waiters: [] };
      },
      data(s, chunk) {
        s.data.buffer += chunk.toString("utf8");
        let nl = s.data.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = s.data.buffer.slice(0, nl);
          s.data.buffer = s.data.buffer.slice(nl + 1);
          if (line.trim().length > 0) {
            const w = s.data.waiters.shift();
            if (w) w(JSON.parse(line));
          }
          nl = s.data.buffer.indexOf("\n");
        }
      },
    },
  });
  sockets.push(socket);
  const next = (): Promise<unknown> => new Promise((r) => socket.data.waiters.push(r));
  const reply = next();
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.write(`${JSON.stringify(hello)}\n`);
  await reply;
  return {
    send(req) {
      const frame = next();
      socket.write(`${JSON.stringify(req)}\n`);
      return frame.then((v) => DispatchResponseSchema.parse(v));
    },
  };
}

// An McpCaller over a fresh socket, as the `mcp` caller, honoring the per-call session override —
// the seam the handoff handler leans on (each handoff authors into its OWN session on its Track;
// ratify reads the session off the envelope context, so the override must reach it).
async function handoffCaller(): Promise<McpCaller> {
  const client = await openClient();
  let n = 0;
  return {
    send(method, params, nowMs, session) {
      return client.send({
        protocolVersion: PROTOCOL_VERSION,
        callId: `mcp-${n++}`,
        caller: "mcp",
        method,
        params,
        context: session ? { nowMs, session } : { nowMs },
      });
    },
  };
}

function parseToolJson(result: { content: { text: string }[]; isError?: boolean }): unknown {
  expect(result.isError).toBeFalsy();
  const text = result.content[0]?.text ?? "";
  return JSON.parse(text);
}

// Read a stored Item back through the renderer's itemState route (full Item, incl. provenance + hints).
async function fetchItem(id: string): Promise<{
  provenance: { tainted: boolean };
  hints: { level: number; text: string }[];
  conceptLinks: string[];
}> {
  const client = await openClient();
  const res = await client.send({
    protocolVersion: PROTOCOL_VERSION,
    callId: "inspect-0",
    caller: "renderer",
    method: "itemState",
    params: { item: id },
    context: { nowMs: 9_000_000 },
  });
  return (
    res.result as {
      value: {
        provenance: { tainted: boolean };
        hints: { level: number; text: string }[];
        conceptLinks: string[];
      };
    }
  ).value;
}

// The dashboard's own read (subjectOverview) — the "next `tuitor` visit shows the Track naturally"
// half of the flagship claim, verified through the exact route the home screen paints from.
async function dashboardTracks(): Promise<{ id: string; topic: string; concepts: number }[]> {
  const client = await openClient();
  const res = await client.send({
    protocolVersion: PROTOCOL_VERSION,
    callId: "dash-0",
    caller: "renderer",
    method: "subjectOverview",
    params: {},
    context: { nowMs: 9_000_000 },
  });
  const v = res.result as {
    value: {
      subjects: { tracks: { id: string; topic: string; concepts: number }[] }[];
      ungrouped: { id: string; topic: string; concepts: number }[];
    };
  };
  return [...v.value.subjects.flatMap((s) => s.tracks), ...v.value.ungrouped];
}

const HANDOFF = {
  title: "  The auth-flow   refactor ",
  summary: "Extracted token refresh into middleware; sessions now rotate refresh tokens.",
  items: [
    {
      front: "Where does token refresh live after the refactor?",
      back: "In the auth middleware, not the request handlers.",
      concept: "Token refresh",
    },
    {
      // No concept — falls back to the handoff's headline topic.
      front: "What rotates on every session renewal now?",
      back: "The refresh token.",
    },
  ],
  source: "claude-code",
};

describe("MCP create_lesson_handoff", () => {
  test("mints tainted, scheduled Items in one well-titled Track the dashboard shows", async () => {
    const caller = await handoffCaller();
    const out = parseToolJson(await createLessonHandoff(caller, HANDOFF, 4_000_000)) as {
      track: string;
      title: string;
      itemsCreated: number;
      itemsExisting: number;
    };
    // The messy title normalizes into the clean dashboard topic and a stable Track slug.
    expect(out.track).toBe("track:handoff:the-auth-flow-refactor");
    expect(out.title).toBe("The auth-flow refactor");
    expect(out.itemsCreated).toBe(2);
    expect(out.itemsExisting).toBe(0);

    // The dashboard's own route shows the Track under its clean topic — no dashboard code was taught
    // about handoffs.
    const tracks = await dashboardTracks();
    const t = tracks.find((x) => x.id === out.track);
    expect(t).toBeDefined();
    expect(t?.topic).toBe("The auth-flow refactor");
    expect(t?.concepts).toBe(2); // "Token refresh" + the title-fallback concept

    // Both cards are real scheduled Items surfacing in the review queue with their Track-scoped
    // Concepts (the create_review_item circuit, reused verbatim).
    const reader = await handoffCaller();
    const due = parseToolJson(await getDueReviews(reader, 5_000_000)) as {
      count: number;
      due: { item: string; prompt: string; concepts: string[] }[];
    };
    expect(due.count).toBe(2);
    const withConcept = due.due.find(
      (d) => d.prompt === "Where does token refresh live after the refactor?",
    );
    const withoutConcept = due.due.find(
      (d) => d.prompt === "What rotates on every session renewal now?",
    );
    expect(withConcept?.concepts).toContain("handoff-concept:the-auth-flow-refactor:token-refresh");
    expect(withoutConcept?.concepts).toContain(
      "handoff-concept:the-auth-flow-refactor:the-auth-flow-refactor",
    );

    // Foreign-agent text is the restriction carrier (ADR-0016/0023/0027): every minted Item is born
    // untrusted, and its hint ladder is complete (3 non-empty rungs — offline review never waits).
    for (const d of due.due) {
      const item = await fetchItem(d.item);
      expect(item.provenance.tainted).toBe(true);
      expect(item.hints).toHaveLength(3);
      expect(item.hints.every((h) => h.text.trim().length > 0)).toBe(true);
    }
  });

  test("re-sending the same handoff is idempotent (nothing re-created, queue unchanged)", async () => {
    const caller = await handoffCaller();
    parseToolJson(await createLessonHandoff(caller, HANDOFF, 4_000_000));
    const again = parseToolJson(await createLessonHandoff(caller, HANDOFF, 4_100_000)) as {
      itemsCreated: number;
      itemsExisting: number;
    };
    expect(again.itemsCreated).toBe(0);
    expect(again.itemsExisting).toBe(2);
    const reader = await handoffCaller();
    const due = parseToolJson(await getDueReviews(reader, 5_000_000)) as { count: number };
    expect(due.count).toBe(2);
  });

  test("a second handoff on the same title reuses the Track (no near-duplicate)", async () => {
    const caller = await handoffCaller();
    const first = parseToolJson(await createLessonHandoff(caller, HANDOFF, 4_000_000)) as {
      track: string;
    };
    const followUp = parseToolJson(
      await createLessonHandoff(
        caller,
        {
          title: "The auth-flow refactor", // already-clean spelling of the same title
          summary: "Follow-up: added CSRF double-submit to the same flow.",
          items: [{ front: "What CSRF defense was added?", back: "Double-submit cookie." }],
        },
        4_200_000,
      ),
    ) as { track: string; itemsCreated: number };
    // Same clean title -> same Track id: the follow-up lands in the existing Track, it never forks
    // the near-duplicate the live-dogfood track-hygiene finding complained about.
    expect(followUp.track).toBe(first.track);
    expect(followUp.itemsCreated).toBe(1);
    const tracks = await dashboardTracks();
    expect(tracks.filter((t) => t.id.startsWith("track:handoff:the-auth-flow")).length).toBe(1);
  });

  test("a blank-after-trim title is refused before any Track is created", async () => {
    const caller = await handoffCaller();
    // zod's min(1) admits "   " — the handler's own trim-check must catch it, loudly.
    const out = await createLessonHandoff(
      caller,
      { title: "   ", summary: "s", items: [{ front: "f", back: "b" }] },
      4_000_000,
    );
    expect(out.isError).toBe(true);
    expect(out.content[0]?.text).toContain("non-blank `title`");
    expect(await dashboardTracks()).toHaveLength(0);
  });

  test("malformed payloads are refused at the SDK boundary; nothing is half-authored", async () => {
    const caller = await handoffCaller();
    // Drive REAL tools/call requests over an in-memory transport pair, so the SDK runs its actual zod
    // inputSchema validation — exactly the boundary an external host client crosses.
    const server = buildMcpServer(
      caller,
      () => 4_000_000,
      async () => ({ session: "unused", activity: "unused" }),
    );
    const client = new Client({ name: "test", version: "0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const malformed: Record<string, unknown>[] = [
      { summary: "s", items: [{ front: "f", back: "b" }] }, // missing title
      { title: "T", summary: "s", items: [] }, // empty items (min 1)
      { title: "T", summary: "s", items: [{ front: "", back: "b" }] }, // empty front
      { title: "T", summary: "s", items: [{ front: "f", back: "b" }], source: "" }, // empty source
      {
        // Over the 20-card cap: a handoff is a seed, not a review-queue dump.
        title: "T",
        summary: "s",
        items: Array.from({ length: 21 }, (_, i) => ({ front: `f${i}`, back: "b" })),
      },
    ];
    for (const args of malformed) {
      const res = await client.callTool({ name: "create_lesson_handoff", arguments: args });
      expect(res.isError).toBe(true);
    }
    await client.close();
    // The SDK rejected each request before the handler ran — no Track and no Item was ever authored.
    expect(await dashboardTracks()).toHaveLength(0);
  });
});

describe("MCP surface v2 (additive evolution)", () => {
  test("create_lesson_handoff is appended EXPERIMENTAL; the four v1 tools stay STABLE and untouched", () => {
    // The surface table is the contract (docs/STABILITY.md): the new tool appends at since:2 as
    // experimental; the v1 four keep their tier and since — nothing was repurposed.
    expect(MCP_SURFACE_VERSION).toBe(2);
    expect(MCP_SURFACE.create_lesson_handoff).toEqual({ tier: "experimental", since: 2 });
    const v1 = [
      "get_due_reviews",
      "get_learner_profile",
      "record_outcome",
      "create_review_item",
    ] as const;
    for (const name of v1) expect(MCP_SURFACE[name]).toEqual({ tier: "stable", since: 1 });

    // And at the tool boundary: the appended tool warns EXPERIMENTAL; every v1 description still
    // carries the STABLE marker.
    const noopCaller: McpCaller = { send: () => Promise.reject(new Error("not called")) };
    const server = buildMcpServer(
      noopCaller,
      () => 0,
      async () => ({ session: "s", activity: "a" }),
    );
    const tools = (
      server as unknown as { _registeredTools: Record<string, { description?: string }> }
    )._registeredTools;
    const handoffDesc = tools.create_lesson_handoff?.description ?? "";
    expect(handoffDesc).toContain(
      `EXPERIMENTAL (MCP surface v${MCP_SURFACE_VERSION}; may change without a deprecation cycle)`,
    );
    for (const name of v1) {
      const desc = tools[name]?.description ?? "";
      expect(desc).toContain(`STABLE (MCP surface v${MCP_SURFACE_VERSION})`);
      expect(desc).not.toContain("EXPERIMENTAL");
    }
  });
});
