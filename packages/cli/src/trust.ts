import {
  type DispatchResponse,
  PROTOCOL_VERSION,
  type TrustedSource,
  TrustedSource as TrustedSourceSchema,
} from "@tuitor/schemas";
import { z } from "zod";
import { type Conn, call, connectOrSpawn, disconnect } from "./client";

// The trust surface (ADR-0027 slice 3): make restriction visible and give the learner an explicit
// trust choice over an ingested outside source. Default stays RESTRICTED (a session built from an
// untrusted source runs no unreviewed T3 code). The learner can:
//   - `tuitor learn --trust <file>`  — vouch for THIS source so the session opens Trusted (no review
//      prompts), and (interactively) remember it always.
//   - answer the entry prompt "Trust this source / Always trust" when ingesting without --trust.
//   - `tuitor trust --list` / `tuitor trust --forget <path>` to manage the persisted always-trust list.
// Persisted always-trust is per-source-path, stored daemon-side (trusted_sources table). Only the
// renderer caller writes it — a malicious file can never mark ITSELF trusted (the routes are
// renderer-only); the human is the only one who trusts.
//
// The IO/confirm/caller seams are injected so the command + the entry decision are testable units with
// no socket and no TTY (mirroring bless.ts), and production wires the real socket + stdin prompt.

export type TrustIO = { out: (s: string) => void; err: (s: string) => void };
const stdio: TrustIO = {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
};

// The learner's entry-prompt answer over an ingested untrusted source. `restricted` (the default,
// Enter/anything else) keeps the session Restricted; `trust` opens it Trusted for this session only;
// `always` opens it Trusted AND persists the path so the next session honors it.
export type TrustChoice = "restricted" | "trust" | "always";

// Ask the learner how to treat an ingested source. Injected so a test answers deterministically; the
// production default reads one line from stdin and maps it. Default (empty/anything unrecognized) is
// the safe one: stay Restricted.
export type AskTrust = (filename: string) => Promise<TrustChoice>;

const ENTRY_PROMPT = (filename: string): string =>
  `\n"${filename}" is an outside source. By default this lesson is Restricted: any custom widget the ` +
  `tutor writes will pause for your review before it runs.\n` +
  `  [t] trust this source for this session   [a] always trust this source   [Enter] stay restricted\n` +
  `> `;

async function readTrustChoice(filename: string): Promise<TrustChoice> {
  process.stdout.write(ENTRY_PROMPT(filename));
  for await (const line of console as unknown as AsyncIterable<string>) {
    const a = line.trim().toLowerCase();
    if (a === "a" || a === "always") return "always";
    if (a === "t" || a === "trust") return "trust";
    return "restricted";
  }
  return "restricted";
}

// The pure entry decision (ADR-0027 slice 3): given whether the ingest path is already on the
// persisted always-trust list, the --trust flag, and the interactive choice, decide whether to
// restrict the session and whether to persist the path. Kept pure so runLearn's trust wiring is
// pinned without a socket or a TTY.
//   - alreadyTrusted  → Trusted, no restriction, no re-persist (the path is already remembered).
//   - --trust flag    → Trusted this session; persist too (an explicit "I vouch for this file").
//   - choice "always" → Trusted + persist.
//   - choice "trust"  → Trusted this session only, do not persist.
//   - otherwise       → Restricted (the default).
export function decideTrust(input: {
  alreadyTrusted: boolean;
  trustFlag: boolean;
  choice: TrustChoice;
}): { restrict: boolean; persist: boolean } {
  if (input.alreadyTrusted) return { restrict: false, persist: false };
  if (input.trustFlag) return { restrict: false, persist: true };
  if (input.choice === "always") return { restrict: false, persist: true };
  if (input.choice === "trust") return { restrict: false, persist: false };
  return { restrict: true, persist: false };
}

// The production entry-prompt ask, exported so runLearn defaults to it.
export const askTrust: AskTrust = readTrustChoice;

// The one Dispatch seam the ingest-trust step rides — the same `send` shape as flow.ts's Caller, so a
// test stands an in-process Dispatch behind it (no socket). Kept structural (not an import of flow.ts)
// so this module has no CLI-internal dependency cycle.
export interface IngestCaller {
  send(method: string, params: Record<string, unknown>, nowMs: number): Promise<DispatchResponse>;
}

// Apply the entry-trust decision for an ingested source (ADR-0027 slice 3). Reads whether the path is
// already on the persisted always-trust list, asks the learner (unless the flag/remembered-trust makes
// the prompt moot), folds it through decideTrust, then PERSISTS the path (if vouched) and RESTRICTS the
// session (unless trusted). Returns whether the session was restricted. The trustSource/isSourceTrusted/
// restrictSession routes are all renderer-only writes, so only this human-driven path reaches them — a
// malicious file can never trust itself. Extracted from runLearn so the wiring is one testable unit with
// no renderer/agent (the live session) behind it.
export async function applyIngestTrust(
  caller: IngestCaller,
  session: string,
  source: { path: string; filename: string },
  opts: { trust?: boolean; ask?: AskTrust },
  clock: () => number,
): Promise<{ restricted: boolean }> {
  const trustRes = await caller.send("isSourceTrusted", { path: source.path }, clock());
  const alreadyTrusted = (okValue(trustRes, "isSourceTrusted") as { trusted: boolean }).trusted;
  // Only prompt when there is a real decision: not pre-trusted and not already vouched by --trust.
  const choice =
    alreadyTrusted || opts.trust
      ? ("restricted" as const)
      : await (opts.ask ?? askTrust)(source.filename);
  const { restrict, persist } = decideTrust({
    alreadyTrusted,
    trustFlag: opts.trust === true,
    choice,
  });
  if (persist) {
    okValue(await caller.send("trustSource", { path: source.path }, clock()), "trustSource");
  }
  if (restrict) {
    // Restrict before the lesson opens: an untrusted source of unknown provenance runs no unreviewed T3
    // code (ADR-0027). The daemon surfaces the plain-English RESTRICTED notice in-frame on this apply.
    okValue(
      await caller.send(
        "restrictSession",
        {
          session,
          // sourcePath is the persisted-always-trust key (ADR-0027 slice 4): the daemon retains it so
          // a later fresh-T3 review pane can offer "approve & always trust this source", persisting
          // exactly this path.
          cause: {
            origin: "ingestion",
            detail: `ingested ${source.filename}`,
            sourcePath: source.path,
          },
        },
        clock(),
      ),
      "restrictSession",
    );
  }
  return { restricted: restrict };
}

const ListResult = z.object({ sources: z.array(TrustedSourceSchema) });

function rendererRequest(method: string, params: Record<string, unknown>) {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: `trust-${method}-${Date.now()}`,
    caller: "renderer" as const,
    method,
    params,
    context: { nowMs: Date.now() },
  };
}

function okValue(res: DispatchResponse, method: string): unknown {
  if (res.result.outcome === "refusal") {
    throw new Error(`${method} refused: ${res.result.refusal.reason}`);
  }
  if (res.result.outcome === "error") {
    throw new Error(`${method} failed: ${res.result.error.message}`);
  }
  return res.result.value;
}

// `tuitor trust --list` / `tuitor trust --forget <path>`: manage the persisted always-trust list.
// `--list` (or no args) prints every remembered source; `--forget <path>` removes one. The caller/IO
// seams are injected so the command is one testable unit with no socket.
export type TrustDeps = {
  caller?: (env: Record<string, string | undefined>) => Promise<{ conn: Conn }>;
  io?: TrustIO;
};

export async function runTrust(
  args: string[],
  env: Record<string, string | undefined> = process.env,
  deps: TrustDeps = {},
): Promise<void> {
  const io = deps.io ?? stdio;
  const open = deps.caller ?? (async (e) => ({ conn: await connectOrSpawn(e) }));
  const { conn } = await open(env);
  try {
    const forgetIdx = args.indexOf("--forget");
    if (forgetIdx !== -1) {
      const path = args[forgetIdx + 1];
      if (!path) {
        io.err("usage: tuitor trust --forget <path>\n");
        process.exitCode = 2;
        return;
      }
      const res = okValue(
        await call(conn, rendererRequest("forgetTrustedSource", { path })),
        "forgetTrustedSource",
      ) as { removed: boolean };
      io.out(res.removed ? `forgot ${path}\n` : `${path} was not on the trusted list\n`);
      return;
    }
    // Default (and explicit --list): print the persisted always-trust list.
    const value = ListResult.parse(
      okValue(await call(conn, rendererRequest("listTrustedSources", {})), "listTrustedSources"),
    );
    if (value.sources.length === 0) {
      io.out("No always-trusted sources. Run  tuitor learn --trust <file>  to vouch for one.\n");
      return;
    }
    io.out("Always-trusted sources:\n");
    for (const s of value.sources) io.out(`  ${formatTrustedSource(s)}\n`);
  } finally {
    disconnect(conn);
  }
}

// One trusted-source row formatted for `tuitor trust --list` — path plus when it was vouched for.
export function formatTrustedSource(s: TrustedSource): string {
  return `${s.path}  (trusted ${new Date(s.trustedMs).toISOString().slice(0, 10)})`;
}
