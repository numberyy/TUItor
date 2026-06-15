import {
  type DispatchResponse,
  type ExtensionManifest,
  type InstalledExtension,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { call, connectOrSpawn, disconnect } from "./client";

// `tuitor install <dir>` + `tuitor extensions --list` (roadmap 06 "The installed rung"; ADR-0014/0019/
// 0021). The install ceremony is the deliberate-install trust act — the human-only entry point that
// places an extension's capabilities at the `installed` rung, exactly like `tuitor bless` promotes a
// component to `blessed`. It mirrors bless.ts step-for-step:
//   1. previewExtension (non-mutating): the daemon validates the manifest + runs the accident scan and
//      hands BOTH back — the load-bearing review payload, shown before any code runs.
//   2. Show the human the manifest summary + the import scan (hygiene, not security; SECURITY.md).
//   3. Ask y/N. On "yes", call installExtension — the renderer-only route that persists the install
//      ledger row + the installed-rung capability rows. No "yes" → nothing installed.
// The send/IO/confirm seams are injected so the ceremony is one testable unit with no socket and no TTY
// (mirroring bless.ts); production wires the real socket + a y/N stdin prompt.

export type InstallIO = {
  out: (s: string) => void;
  err: (s: string) => void;
};

const stdio: InstallIO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

// The human approval gate: returns true to install. Injected so a test answers deterministically; the
// production default reads a single y/N line from stdin (no install without an explicit "yes").
export type InstallConfirm = (prompt: string) => Promise<boolean>;

async function readYesNo(prompt: string): Promise<boolean> {
  process.stdout.write(prompt);
  for await (const line of console as unknown as AsyncIterable<string>) {
    return /^\s*y(es)?\s*$/i.test(line);
  }
  return false;
}

// The one Dispatch seam the ceremony rides — the same shape bless.ts uses, so a test stands an
// in-process Dispatch behind it (no socket) and production wraps connectOrSpawn/call.
export type InstallCaller = (
  method: string,
  params: Record<string, unknown>,
) => Promise<DispatchResponse>;

export type InstallDeps = {
  caller?: (
    env: Record<string, string | undefined>,
  ) => Promise<{ send: InstallCaller; close: () => void }>;
  io?: InstallIO;
  confirm?: InstallConfirm;
};

async function socketCaller(
  env: Record<string, string | undefined>,
): Promise<{ send: InstallCaller; close: () => void }> {
  const conn = await connectOrSpawn(env);
  let n = 0;
  return {
    send: (method, params) =>
      call(conn, {
        protocolVersion: PROTOCOL_VERSION,
        callId: `install-${n++}`,
        caller: "renderer",
        method,
        params,
        context: { nowMs: Date.now() },
      }),
    close: () => disconnect(conn),
  };
}

function reasonOf(r: DispatchResponse["result"]): string {
  return r.outcome === "refusal" ? r.refusal.reason : r.outcome === "error" ? r.error.message : "";
}

export async function runInstall(
  dir: string,
  env: Record<string, string | undefined> = process.env,
  deps: InstallDeps = {},
): Promise<void> {
  const io = deps.io ?? stdio;
  const confirm = deps.confirm ?? readYesNo;
  const { send, close } = await (deps.caller ?? socketCaller)(env);
  try {
    // 1. The non-mutating review payload (the daemon's own manifest parse + accident scan).
    const review = await send("previewExtension", { path: dir });
    if (review.result.outcome !== "ok") {
      io.err(`cannot install ${dir}: ${reasonOf(review.result)}\n`);
      process.exitCode = 1;
      return;
    }
    const { manifest, scan } = review.result.value as {
      manifest: ExtensionManifest;
      scan: { module: string; reason: string }[];
    };
    // 2. Show the human the manifest summary + the import scan — the load-bearing review (ADR-0019).
    io.out(formatReview(manifest, scan));
    // 3. The human's explicit y/N. No "yes" → nothing installed.
    const approved = await confirm(
      `Install ${manifest.name}@${manifest.version} (places its capabilities at the installed rung)? [y/N] `,
    );
    if (!approved) {
      io.out("not installed.\n");
      return;
    }
    const installed = await send("installExtension", { path: dir });
    if (installed.result.outcome !== "ok") {
      io.err(`install refused: ${reasonOf(installed.result)}\n`);
      process.exitCode = 1;
      return;
    }
    const { extension } = installed.result.value as { extension: InstalledExtension };
    io.out(`installed ${extension.id}.\n`);
  } finally {
    close();
  }
}

// The review block the human reads before approving: identity, the install-ledger description, the
// derived capability set, and the import scan (hygiene, not security — every flagged module is shown
// with the daemon's "this is not a boundary" reason). Plain text, no judgement — the human decides.
function formatReview(
  manifest: ExtensionManifest,
  scan: { module: string; reason: string }[],
): string {
  const c = manifest.contributes;
  const caps = [
    c.graders?.length && `graders (${c.graders.map((g) => g.graderType).join(", ")})`,
    c.sceneNodes?.length && `scene-nodes (${c.sceneNodes.map((n) => n.type).join(", ")})`,
    c.prefabs?.length && `prefabs (${c.prefabs.map((p) => p.name).join(", ")})`,
    c.tools?.length && `tools (${c.tools.map((t) => t.method).join(", ")})`,
    c.themes?.length && `themes (${c.themes.map((t) => t.name).join(", ")})`,
    c.wakePolicies?.length && `wake-policies (${c.wakePolicies.map((w) => w.name).join(", ")})`,
    c.skillPacks?.length && `skill-packs (${c.skillPacks.map((s) => s.subject).join(", ")})`,
  ]
    .filter(Boolean)
    .join("; ");
  const lines = [
    `install review — ${manifest.name}@${manifest.version}`,
    `  description: ${manifest.description}`,
    `  api targeted: [${manifest.api.min},${manifest.api.max}]`,
    `  contributes: ${caps || "(nothing yet)"}`,
    "",
  ];
  if (scan.length === 0) {
    lines.push("import scan: clean (hygiene check, not a security boundary — SECURITY.md).");
  } else {
    lines.push(
      "import scan flagged (hygiene, NOT a security boundary — your install IS the boundary):",
    );
    for (const s of scan) lines.push(`  ${s.module}: ${s.reason}`);
  }
  lines.push("");
  return lines.join("\n");
}

// `tuitor extensions --list`: the install ledger — the human's prior install trust acts. A read; any
// caller may make it. Newest install first (the daemon's `list` order). The injected seams mirror
// runInstall so it is testable without a socket.
export async function runExtensions(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  deps: InstallDeps = {},
): Promise<void> {
  const io = deps.io ?? stdio;
  // `--list` is the only (and default) subcommand for now; an unknown subcommand is a usage error.
  const sub = args.find((a) => !a.startsWith("--")) ?? args.find((a) => a.startsWith("--"));
  if (sub !== undefined && sub !== "--list" && sub !== "list") {
    io.err("usage: tuitor extensions --list\n");
    process.exitCode = 2;
    return;
  }
  const { send, close } = await (deps.caller ?? socketCaller)(env);
  try {
    const res = await send("listExtensions", {});
    if (res.result.outcome !== "ok") {
      io.err(`${reasonOf(res.result)}\n`);
      process.exitCode = 1;
      return;
    }
    const { extensions } = res.result.value as { extensions: InstalledExtension[] };
    if (extensions.length === 0) {
      io.out("no extensions installed. Install one with `tuitor install <dir>`.\n");
      return;
    }
    io.out(`installed extensions (${extensions.length}):\n`);
    for (const e of extensions) {
      const flag = e.enabled ? "" : " (disabled)";
      io.out(`  ${e.id}${flag} — ${e.manifest.description}\n`);
    }
  } finally {
    close();
  }
}
