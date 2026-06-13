import { type DispatchResponse, type Manifest, PROTOCOL_VERSION } from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "./client";

// `tuitor bless <component-id>` (v0.3 prereqs §6/§7; ADR-0014/0019). The bless ceremony: the one place
// a Generated Component climbs from quarantined/approved to BLESSED, and it is ALWAYS a human act — no
// agent tool reaches it. The flow:
//   1. Fetch the component's full source + manifest (componentSource) — the load-bearing review payload.
//   2. Show the human the source diff (the whole source, the manifest, the description that becomes the
//      Floor's text) — bless-time review is the load-bearing review (ADR-0019); nothing re-reviews the
//      code at mount, only props are supplied.
//   3. Ask y/N. On "yes", call blessComponent: the daemon re-runs the three admission gates through its
//      injected driver and, on a pass, sets rung='blessed'. A gate failure or a missing driver comes
//      back as a Refusal printed honestly — promotion never happens silently.
// The send/IO/confirm seams are injected so the ceremony is one testable unit with no socket and no TTY
// (mirroring the flow Caller and the shell's onPaste seam); production wires the real socket + y/N prompt.

export type BlessIO = {
  out: (s: string) => void;
  err: (s: string) => void;
};

const stdio: BlessIO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

// The human approval gate: returns true to bless. Injected so a test answers deterministically; the
// production default reads a single y/N line from stdin (no bless without an explicit "yes").
export type BlessConfirm = (prompt: string) => Promise<boolean>;

async function readYesNo(prompt: string): Promise<boolean> {
  process.stdout.write(prompt);
  for await (const line of console as unknown as AsyncIterable<string>) {
    return /^\s*y(es)?\s*$/i.test(line);
  }
  return false;
}

// The one Dispatch seam the ceremony rides — exactly the flow.ts Caller shape, so a test stands an
// in-process Dispatch behind it (no socket) and production wraps connectOrSpawn/call.
export type BlessCaller = (
  method: string,
  params: Record<string, unknown>,
) => Promise<DispatchResponse>;

// The seams runBless drives, so the command logic is one testable unit with no socket and no TTY.
export type BlessDeps = {
  caller?: (
    env: Record<string, string | undefined>,
  ) => Promise<{ send: BlessCaller; close: () => void }>;
  io?: BlessIO;
  confirm?: BlessConfirm;
};

// The production caller: connect to the daemon (auto-spawning one) and send envelopes over the socket.
async function socketCaller(
  env: Record<string, string | undefined>,
): Promise<{ send: BlessCaller; close: () => void }> {
  const conn = await connectOrSpawn(env);
  let n = 0;
  return {
    send: (method, params) =>
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `bless-${n++}`,
        caller: "renderer",
        method,
        params,
        context: { nowMs: Date.now() },
      }),
    close: () => disconnect(conn),
  };
}

export async function runBless(
  id: string,
  env: Record<string, string | undefined> = process.env,
  deps: BlessDeps = {},
): Promise<void> {
  const io = deps.io ?? stdio;
  const confirm = deps.confirm ?? readYesNo;
  const { send, close } = await (deps.caller ?? socketCaller)(env);
  try {
    // 1. The source-diff review payload (source crosses here deliberately — this IS the review).
    const review = await send("componentSource", { id });
    if (review.result.outcome !== "ok") {
      io.err(
        `cannot bless ${id}: ${review.result.outcome === "refusal" ? review.result.refusal.reason : review.result.error.message}\n`,
      );
      process.exitCode = 1;
      return;
    }
    const c = review.result.value as {
      id: string;
      rung: string;
      source: string;
      manifest: Manifest;
    };
    // 2. Show the human the source + manifest — the load-bearing review (ADR-0019).
    io.out(formatReview(c));
    // 3. The human's explicit y/N. No "yes" → no bless.
    const approved = await confirm(`Bless ${c.id} into the library? [y/N] `);
    if (!approved) {
      io.out("not blessed.\n");
      return;
    }
    // The post-approval promote: the daemon re-runs the admission gates and promotes on a pass.
    const blessed = await send("blessComponent", { id });
    if (blessed.result.outcome !== "ok") {
      io.err(
        `bless refused: ${blessed.result.outcome === "refusal" ? blessed.result.refusal.reason : blessed.result.error.message}\n`,
      );
      process.exitCode = 1;
      return;
    }
    io.out(`blessed ${c.id}.\n`);
  } finally {
    close();
  }
}

// The review block the human reads before approving: identity + rung, the one-sentence description that
// becomes the Floor's text, the declared events + capabilities, and the full source. Plain text, no
// judgement — the human decides.
function formatReview(c: { id: string; rung: string; source: string; manifest: Manifest }): string {
  const m = c.manifest;
  const events = m.events.map((e) => e.name).join(", ") || "(none)";
  const caps = m.capabilities.join(", ") || "(none)";
  return [
    `bless review — ${c.id} (currently ${c.rung})`,
    `  description (Floor text): ${m.description}`,
    `  declared events: ${events}`,
    `  capabilities: ${caps}`,
    "",
    "--- source ---",
    c.source,
    "--- end source ---",
    "",
  ].join("\n");
}
