import type { Database } from "bun:sqlite";
import {
  AnimationTransportProps,
  ArtifactRef,
  AttemptContext,
  type Caller,
  type CanvasOp,
  type Capability,
  CellsDetail,
  DifficultyEstimate,
  type Digest,
  type DispatchRequest,
  DispatchRequest as DispatchRequestSchema,
  type DispatchResponse,
  Event,
  GRADER_FORMATS,
  GraderType,
  HintLadder,
  InterleaveDueParams,
  ItemBody,
  Item as ItemSchema,
  JudgeVerdict,
  Manifest,
  ManipulableParamProps,
  MintMisconceptionParams,
  MountArtifact,
  type MountState,
  Placement,
  PREFAB_PROPS_SCHEMAS,
  PROTOCOL_VERSION,
  ProgressSyllabusParams,
  ProposeSyllabusParams,
  type Provenance,
  RatifySyllabusParams,
  RECAP_WANT,
  type Refusal,
  RequestCellsParams,
  RestrictionCause,
  type Rung,
  RunRequest,
  type RunResult,
  restrictionNotice,
  ScaffoldParams,
  type Scene,
  ScenePatch,
  Scene as SceneSchema,
  SessionPosture,
  type SessionUsage,
  SetWakePolicyParams,
  Signal,
  SnapshotParams,
  SyllabusStateParams,
  TrustSourceParams,
  UsageReport,
  type WorkedExampleStep,
} from "@tuitor/schemas";
import { z } from "zod";
import {
  type AgentHandle,
  type AgentSpawnConfig,
  type JudgeSpawnConfig,
  spawnAgent,
  superviseJudge,
} from "./agent-supervisor";
import { Canvas } from "./canvas";
import type { AdmissionDriver } from "./component-admission";
import { ComponentLibrary } from "./component-library";
import { Conductor } from "./conductor";
import { loadVec } from "./db";
import { type DigestRecords, EventDigest } from "./eventdigest";
import { ExtensionRegistry } from "./extensions";
import { grade, gradeOfOutcome } from "./grader";
import { Journal } from "./journal";
import { propsSchemaProblems } from "./props-check";
import { type ItemProposal, Registrar, type Result, slugMisconception } from "./registrar";
import { Sandbox } from "./sandbox";
import { Sessions } from "./sessions";
import {
  provenanceOfConceptIds,
  provenanceOfIds,
  provenanceOfItems,
  type RestrictionCtx,
  type RestrictionDecl,
  Trust,
} from "./trust";

// A Digest sink: where the EventDigest's wake-up Digests go. The server registers one per
// subscribed session (the socket that sent a Subscribe frame). A session with no subscriber
// — every review session, and any session before its agent attaches — has no sink, and its
// Digests are dropped, which is correct (doc 6 §8 decision 5). The sink is push-only; the
// daemon never blocks on it.
export type DigestSink = (digest: Digest) => void;

// A Canvas sink: where a session's Canvas mutations go (live-session loop design §1). The server
// registers one per canvas-subscribed connection (a live renderer that sent a subscribe_canvas
// frame). A CanvasOp is pushed after each authoritative Canvas-mutating route commits — it is
// DELIVERY of an already-journaled mount/patch/unmount/advanceStep, never a new source of truth,
// so the daemon stays authoritative and replay re-derives the pushes from the journaled calls. A
// session with no canvas subscriber (every review session, any live session before its renderer
// attaches) has no sink and its mutations are dropped, which is correct. Push-only; never blocks.
export type CanvasSink = (op: CanvasOp) => void;

// What Dispatch needs to spawn the per-session agent child (ADR-0017, design §2). The socket path
// and data dir are the daemon's own (the agent connects back over the same socket and reads OAuth
// creds from <dataDir>/auth.json); `spawn` is the supervisor factory, injectable so a test stands a
// trivial token-free process in for the real pi agent (the scripted/stub adapter is the replay
// seam — the pi agent is never part of byte-stable replay, like the judge/mcp children). Omitted
// entirely by callers that never start an agent (every test that does not exercise startAgent).
export type DispatchOptions = {
  warmWindowMs?: number;
  socketPath?: string;
  dataDir?: string;
  spawn?: (config: AgentSpawnConfig) => AgentHandle;
  // The judge-supervisor factory (P1-5; ADR-0017), injectable exactly like `spawn` so a test stands a
  // token-free stub in for the real tuitor-judge child. Undefined → startJudge uses superviseJudge.
  superviseJudge?: (config: JudgeSpawnConfig) => AgentHandle;
  // The bless admission-driver seam (v0.3 prereqs §1; ADR-0019), injected exactly like `spawn`. The
  // three bless gates need an offscreen render + event drive of the component, which is a renderer
  // round-trip — out of the daemon's render-loop reach by invariant — so the driver is injected: the
  // production driver round-trips to a renderer, a test stands a deterministic SCRIPTED/FIXTURE
  // Generated Component in its place (mirroring the agent-spawn stub). Absent → blessComponent Refuses
  // (a daemon stood up with no driver cannot run the gates), never silently blesses ungated.
  admissionDriver?: AdmissionDriver;
};

// Dispatch (CONTEXT; doc 6 §3, §7): the single typed front door. Every client call rides a
// DispatchRequest envelope and gets a DispatchResponse back. Dispatch validates the
// envelope and the method params against @tuitor/schemas, enforces the session-restriction gate
// (the Trust module, ADR-0027) before any tier logic, routes to the Registrar (and to the
// Canvas/Grader/Conductor as they land), and
// writes the Journal. Invalid or unknown calls produce Refusals, never throws (a Refusal is
// a correct, structured return value carrying permitted alternatives).
//
// The clock and any randomness are injected through the request context (ADR-0010): no
// ambient Date.now or Math.random anywhere on the call path, so recorded sessions replay
// byte-identically. The Registrar's own clock is wired to read the in-flight context, so a
// single injected `nowMs` drives every timestamp a call writes.

const KNOWN_CALLERS: ReadonlySet<Caller> = new Set([
  "renderer",
  "agent",
  "conductor",
  "mcp",
  "judge",
]);

// The daemon-instance capability bundle a route reaches for the methods that touch per-session
// machinery the Registrar does not own — the EventDigest (emitEvent/setWakePolicy), the cost meter
// (reportUsage/sessionUsage), the agent-child lifecycle (startAgent), the sandbox precompute
// (runCode/gradeCodeAttempt), and the restrictSession apply. Folding these once-special-cased wire
// methods into the ROUTES table (audit §4 candidate D) means a route handler — not a hand-written
// if-branch in dispatch() — needs to call them, so they are exposed here behind one typed seam, the
// same way `approvals`/`pushReviewComponent`/`trust` already reach Dispatch internals from a route.
// Every closure binds the live Dispatch, so a route mutates the one authoritative copy (no duplicated
// state). Pure DELIVERY of the same operations the if-ladder ran — behaviour-preserving by construction.
type DaemonCtx = {
  // The sandbox run precomputed BEFORE the transaction (a typed pre-hook; sandbox runs are not
  // transactional). runCode returns it; gradeCodeAttempt grades on it. Undefined for any other method.
  prerun: () => RunResult | undefined;
  // Feed one raw UI event into the session's EventDigest and STAGE any produced wake (emitEvent).
  ingestEvent: (session: string, event: Event) => void;
  // Layer per-session wake-policy overrides over the static table (setWakePolicy).
  setWakePolicy: (session: string, overrides: SetWakePolicyParams["overrides"]) => void;
  // Stash the session's opening posture (G1) so the OPENING Digest carries it (learnTrack). Set before
  // any event creates the digester; digesterFor applies and clears it.
  setPendingPosture: (session: string, posture: SessionPosture) => void;
  // Has this session been opened in the Registrar? startAgent refuses against a non-session so a
  // stale/mistyped id cannot spawn a stray child.
  sessionExists: (session: string) => boolean;
  // Spawn (once) the session's agent child (startAgent); idempotent — a live agent is a no-op.
  startAgent: (session: string, adapter: "pi" | "scripted") => { spawned: boolean };
  // Fold one turn's usage into the session cumulative and push the running total to the live header
  // (reportUsage); read the cumulative for the status-bar meter (sessionUsage).
  reportUsage: (session: string, report: UsageReport) => SessionUsage;
  sessionUsage: (session: string) => SessionUsage;
  // Wake the agent on a learner's just-made answer (the quiz_answered wake economy). gradeCodeAttempt
  // fires this from its own handler, the same as a prefab quiz does through the record post-block.
  emitAnswerWake: (session: string, caller: string, signal: Signal) => void;
};

// A route binds a method name to its param schema and a handler over the Registrar. A route may
// attach a per-route memory-out `restriction` declaration (ADR-0027, owned by the Trust module), so
// Dispatch propagates session restriction with zero caller cooperation — if any record the session
// read was born from an untrusted source, the reading session becomes Restricted. The declaration's
// two flavors (records / consumed) and the propagation live in trust.ts; the route only declares.
type RouteCtx = {
  reg: Registrar;
  canvas: Canvas;
  conductor: Conductor;
  sessions: Sessions;
  library: ComponentLibrary;
  // The daemon-instance capability bundle (above): the EventDigest / cost-meter / agent-lifecycle /
  // sandbox-precompute / restrictSession services the once-special-cased wire methods reach now that
  // they are ROUTES entries, not hand-written if-branches.
  daemon: DaemonCtx;
  // Session-scoped, IN-MEMORY component approvals (ADR-0019 decision 3: no approved-hash
  // persistence — approve every component every time in a Restricted session). The map keys are the
  // `name@version` ids the renderer's review-to-unlock cleared for THIS session; the value is the
  // exact reviewed SOURCE the user saw (C2), so the rung-aware mount check can verify the agent's
  // mount artifact carries that same source — never unreviewed code under an approved identity. Lives
  // on Dispatch (like usage/agents), passed into routes that read it.
  approvals: (session: string) => Map<string, string>;
  // The injected bless admission driver (DispatchOptions.admissionDriver), or undefined. blessComponent
  // reads it to run the gates; absent → it Refuses rather than blessing ungated.
  admissionDriver?: AdmissionDriver;
  // Push the review-to-unlock TRIGGER straight to the session's live canvas sink (P1-6; ADR-0019). The
  // mount route calls this when it Refuses a fresh quarantined T3 in a Restricted session, so the renderer
  // surfaces the human review pane (the agent has no approveComponent tool — C1). A transient push like
  // notice/trace: never journaled, never stored, dropped if no live sink. Injected as a closure over
  // Dispatch's canvasSinks (like `approvals`), so a route may push without reaching Dispatch internals.
  pushReviewComponent: (
    session: string,
    name: string,
    version: string,
    source: string,
    trustPath: string | null,
  ) => void;
  // The Trust module (ADR-0027): the mount route consults it for the Restricted-session mount gate.
  // Passed into the ctx so the trust decision stays in one module, not inlined in the route handler.
  trust: Trust;
  // The extension loader + installed rung (roadmap 06). The renderer-only installExtension route
  // drives install() through it; the read routes list installed extensions.
  extensions: ExtensionRegistry;
};
type Route<P> = {
  params: z.ZodType<P>;
  // The fourth arg is the originating request envelope, supplied for the few folded wire methods that
  // need the caller/context to journal a nested apply (restrictSession's cause-row) or to gate by
  // caller (gradeCodeAttempt's answer-wake is renderer-only). The ~60 Registrar routes ignore it — a
  // handler with fewer declared params satisfies the wider signature.
  handle: (ctx: RouteCtx, p: P, session: string, req: DispatchRequest) => Result<unknown>;
  // The callers a route admits (M1; ADR-0014/0019). Absent → any KNOWN_CALLERS caller may call it. A
  // route that promotes, reviews source, or unlocks a component restricts to ['renderer'] so the
  // agent can never reach it even with a hand-crafted envelope: a non-admitted caller is Refused at
  // Dispatch after the ROUTES lookup, before the handler runs. This is the per-method gate the bare
  // KNOWN_CALLERS membership (which admits "agent") is too coarse for — promotion is a human act, and
  // the agent must never see source (componentSource) or self-approve (approveComponent, C1).
  callers?: readonly Caller[];
  // The per-route memory-out restriction declaration (ADR-0027): which text-bearing records this
  // read surfaces, so Dispatch (through the Trust module) propagates restriction by record or by id,
  // and may redirect the restriction subject (a cold resume seeds a fresh Session inside the handler).
  restriction?: RestrictionDecl;
};

function route<P>(r: Route<P>): Route<P> {
  return r;
}

// Common param shapes. `session` rides every request that touches session state; it is the
// restriction subject. The Registrar methods that return nothing meaningful are wrapped to a
// uniform `Result<unknown>` so the router stays one shape.
const ok = <T>(value: T): Result<T> => ({ ok: true, value });

// ItemProposal params (the propose route). The text-bearing fields validate against the
// same schemas the Registrar stores under, so malformed content refuses at the seam rather
// than relying on the Registrar's internal parse.
const ItemProposalSchema = z
  .object({
    id: z.string(),
    graderType: GraderType,
    prompt: z.string(),
    body: ItemBody,
    hints: HintLadder,
    artifactRef: ArtifactRef,
    conceptLinks: z.array(z.string()),
    activityId: z.string(),
    // Struggle-seeded curriculum metadata (v0.2; doc 8). Optional. The misconception refs are
    // validated against the Track vocabulary in the propose handler (not the schema — the schema
    // is pure shape, the vocabulary check needs the DB), refused with the mint alternative.
    difficultyEstimate: DifficultyEstimate.optional(),
    suggestedMisconceptions: z.array(z.string()).optional(),
  })
  .refine(
    // graderType binds body.format (plans/11 §4): refuse an incoherent pairing at the seam,
    // matching the Item schema's binding so propose() never sees one.
    (p) => GRADER_FORMATS[p.graderType].includes(p.body.format),
    { path: ["body", "format"], message: "graderType does not admit this body format" },
  ) satisfies z.ZodType<ItemProposal>;

// restrictSession params (the one Dispatch-level, non-Registrar method). The cause is the
// versioned RestrictionCause carried into the Journal.
const RestrictParams = z.object({ session: z.string(), cause: RestrictionCause });

// webSearch params (G8). The agent's grounding query plus the connection-supplied session. `limit` is
// accepted (forward-compat with a real hosted-search backend) but unused today — see the route.
const WebSearchParams = z.object({
  query: z.string().min(1),
  session: z.string(),
  limit: z.number().int().positive().optional(),
});

// emitEvent params: one raw UI event into the session's EventDigest (doc 6 §4). Lives at
// Dispatch, not the Registrar, because it drives the per-session EventDigest and the Digest
// push — daemon-instance state, not learner memory. The renderer emits these; the daemon
// coalesces and pushes any produced Digests to the session's subscriber.
const EmitEventParams = z.object({ event: Event });

// startAgent params (ADR-0017, design §2): the CLI calls this after opening a native session, the
// daemon spawns the tuitor-agent child for it. `adapter` defaults to "pi" (the real agent); tests
// pass "scripted" for a zero-token driver. Session-scoped daemon-instance state, so it lives at
// Dispatch like emitEvent, not a Registrar route.
const StartAgentParams = z.object({ adapter: z.enum(["pi", "scripted"]).default("pi") });

// agentTrace params (THINKING-TRACES): the agent process forwards the model's throttled, accumulated
// reasoning text. The daemon pushes it STRAIGHT to the session's live canvas sink as a transient `trace`
// CanvasOp — never journaled, never stored in the Canvas, never in the EventDigest. A reasoning trace is
// non-deterministic model output rendered as transient chrome only (local-first: rendered, never stored
// or egressed beyond the LLM call that produced it). Agent-caller only.
const AgentTraceParams = z.object({ text: z.string() });

// agentTool / agentText params (progress-UX design §4/§6): the agent process forwards transient progress
// chrome — a tool-call row (mutating in place start→end by `id`) and the streaming tutor prose tail. Each
// rides the EXACT same not-journaled bypass as agentTrace: intercepted in handle() before any transaction,
// pushed STRAIGHT to the live canvas sink as a transient `tool`/`text` CanvasOp, never via canvasOpFor,
// never stored in the Canvas, never in a late-attach snapshot. The params are the CanvasOp payload minus
// its `type` tag (the daemon stamps that). Agent-caller only — no other client forwards model progress.
const AgentToolParams = z.object({
  phase: z.enum(["start", "end"]),
  id: z.string(),
  name: z.string(),
  summary: z.string().optional(),
  ok: z.boolean().optional(),
  ms: z.number().optional(),
});
const AgentTextParams = z.object({ text: z.string() });

// The transient agent side channels (agentTrace / agentTool / agentText), table-driven so the one
// shared handler (agentSideChannel) covers all three: they differ only in their params schema, the
// noun named in the caller refusal, and the CanvasOp built from the validated params. Each is the
// non-journaled bypass documented on handle()'s interception block — pushed STRAIGHT to the live
// canvas sink, never stored, never replayed. `op` maps the parsed params to its transient CanvasOp
// (the daemon stamps the `type` tag); agentTool spreads the params straight through. The `op`
// signature takes the widest param shape (agentTool's) so all three are assignable; each reads only
// the fields its own schema guarantees, so a trace/text op never touches the tool-only fields.
type SideChannelParams = z.infer<typeof AgentToolParams> & z.infer<typeof AgentTextParams>;
const AGENT_SIDE_CHANNELS: Record<
  string,
  {
    params: z.ZodType<Partial<SideChannelParams>>;
    noun: string;
    subject: string;
    op: (p: SideChannelParams) => CanvasOp;
  }
> = {
  agentTrace: {
    params: AgentTraceParams,
    noun: "reasoning traces",
    subject: "a reasoning trace",
    op: (p): CanvasOp => ({ type: "trace", text: p.text }),
  },
  agentTool: {
    params: AgentToolParams,
    noun: "tool activity",
    subject: "a tool-activity row",
    op: ({ phase, id, name, summary, ok, ms }): CanvasOp => ({
      type: "tool",
      phase,
      id,
      name,
      summary,
      ok,
      ms,
    }),
  },
  agentText: {
    params: AgentTextParams,
    noun: "tutor prose",
    subject: "a prose tail",
    op: (p): CanvasOp => ({ type: "text", text: p.text }),
  },
};

// gradeCodeAttempt params (v0.2 execution-checked grading; roadmap 02 exit criterion 2). The
// learner's `response` is their predicted output (predict_output) or their edited source
// (fix_this / fill_in_blank). The daemon runs the code in the sandbox and decides `correct` by
// execution, never a model guess — the deterministic Grader's run-result mode (plans/08). The
// outcome then rides the ordinary `attempted` Signal through the Registrar, so nobody bypasses it.
const GradeCodeAttemptParams = z.object({
  item: z.string(),
  activity: z.string(),
  response: z.string(),
  hintsUsed: z.number().int().nonnegative(),
  context: AttemptContext,
});

// gradeExtensionAttempt params (roadmap 06 "The installed rung"). An attempt graded by an INSTALLED
// extension's Grader (a graderType no built-in strategy handles, e.g. "regex"). `graderType` travels
// as a route param, NOT the Item's frozen `graderType` enum field — the schema enum stays frozen
// (deterministic|self_asserted|judged); the extension type is resolved at the seam against the loader's
// in-memory grader table. The extension grader reads `response` against the Item body and returns the
// same GradeOutcome the built-ins do; the attempt then rides the ordinary `attempted` Signal through
// the Registrar, exactly like gradeCodeAttempt — nobody bypasses it.
const GradeExtensionAttemptParams = z.object({
  item: z.string(),
  graderType: z.string().min(1),
  activity: z.string(),
  response: z.string(),
  hintsUsed: z.number().int().nonnegative(),
  context: AttemptContext,
});

// Build the sandbox run for a code Item attempt: the source to execute, its language, and the
// run's birth provenance. precomputeRun and gradeCodeAttempt share this so the run is constructed
// once (no duplication, no drift between the precomputed run and the graded one).
//
// predict_output runs the read-only starter and grades on its stdout. fix_this / fill_in_blank
// runs the learner's edited source, then evaluates the execution-check expression as the program's
// FINAL value — read off run.value, never stdout. The intrinsics it needs (Boolean/String) are
// captured into locals (__B/__S) at the very top, BEFORE the learner code runs, so a learner who
// shadows globalThis.Boolean/String cannot forge the verdict (C2): the verdict is computed with
// the pre-learner intrinsics and travels the value channel, which no learner statement can hijack.
function buildCodeRun(
  body: ItemBody & { format: "code_task" },
  response: string,
  provenance: Provenance,
): { source: string; language: "js"; provenance: Provenance } {
  if ((body.activity ?? "fix_this") === "predict_output") {
    return { source: body.starter ?? "", language: "js", provenance };
  }
  const source = `const __B=Boolean,__S=String;\n${response}\n;(__B(${body.executionCheck}))`;
  return { source, language: "js", provenance };
}

// The static accident-scan import allowlist (v0.3 prereqs §3; ADR-0006). A Generated Component may
// import only the renderer's own component substrate — opentui (its renderables) and our schemas (the
// shared types). This is ACCIDENT PREVENTION, not a security boundary: a component author who reaches
// for `node:fs` is almost certainly making an honest mistake, and catching it at generate time is
// kinder than a mount crash. The real boundary is the human review at bless/approve (the scan can be
// trivially evaded by dynamic import, which is exactly why it is never claimed as security).
const IMPORT_ALLOWLIST: ReadonlySet<string> = new Set(["@opentui/core", "@tuitor/schemas"]);

// Scan a component's imports with Bun.Transpiler (no execution — pure static parse, ADR-0007 posture).
// A bare-specifier import outside the allowlist is rejected; relative imports (`./`, `../`) and the
// allowlisted packages pass. A source Bun cannot even parse is rejected too (a syntactically broken
// component should not reach the library). Returns the first offending specifier so the agent can fix it.
function scanImports(source: string): { ok: true } | { ok: false; reason: string } {
  let imports: { path: string }[];
  try {
    imports = new Bun.Transpiler({ loader: "tsx" }).scanImports(source);
  } catch (e) {
    return { ok: false, reason: `source did not parse: ${(e as Error).message}` };
  }
  for (const imp of imports) {
    const spec = imp.path;
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) continue;
    if (!IMPORT_ALLOWLIST.has(spec)) {
      return { ok: false, reason: `import "${spec}" is not in the accident-scan allowlist` };
    }
  }
  return { ok: true };
}

// Capability-vs-rung gate (M3; manifest.ts §: "capabilities beyond `none` require installed";
// roadmap 06 "The installed rung"). A capability beyond "none" requires the `installed` rung — and
// that rung is granted ONLY by the deliberate-install trust act (the renderer-only installExtension
// route via the ExtensionRegistry), NEVER by an agent-authored generated component. So the gate KEYS
// ON RUNG: an installed-rung artifact's caps were human-approved at install and pass; any other rung
// (quarantined/approved/blessed — the agent's path) is still Refused for any cap !== "none". The agent
// can never self-grant a capability: generateComponent stores at the quarantined rung, and a manifest
// smuggled onto a mount artifact is checked against the artifact's stored rung, not its self-claim.
// Returns the first offending capability to name, or undefined when allowed.
function disallowedCapability(manifest: Manifest, rung: Rung | undefined): Capability | undefined {
  if (rung === "installed") return undefined;
  return manifest.capabilities.find((c) => c !== "none");
}

// nextFreeVersion (live-dogfood: refusal ergonomics). The already-exists Refusal must STEER, not just
// block: a live agent hit "component X@1.0.0 already exists" and then blindly probed 1.0.1 → 1.0.4 one
// generateComponent call at a time, burning a full model turn per guess, because the refusal never said
// which version was actually free. Compute the smallest patch bump ABOVE the highest stored semver
// version of the name, so the refusal (and its permitted alternative) can name a version guaranteed
// unstored — strictly greater than every parseable stored version, and a non-semver stored string can
// never collide with a well-formed `maj.min.patch+1`. Manifest.version is a free-form string at the
// schema, so versions that do not parse as `\d+.\d+.\d+` are skipped; when NONE parse there is no
// honest number to name and this returns undefined (the refusal then steers without inventing one).
function nextFreeVersion(versions: string[]): string | undefined {
  let max: [number, number, number] | undefined;
  for (const v of versions) {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
    if (!m) continue;
    const p: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (
      !max ||
      p[0] > max[0] ||
      (p[0] === max[0] && (p[1] > max[1] || (p[1] === max[1] && p[2] > max[2])))
    ) {
      max = p;
    }
  }
  return max ? `${max[0]}.${max[1]}.${max[2] + 1}` : undefined;
}

// Encode-before-test prefab classification (audit P0-1; pre-v1 audit §2c). The daemon owns the
// pedagogy precondition, so it keeps its own small classification of prefab NAMES — it cannot reach
// the renderer's registry (the renderer is a client). Two sets, both narrow on purpose:
//  - ENCODING_PREFABS author an encoding event (a flashcard front shown, a worked-example presented,
//    a code exercise the learner reads + works). A `scene` artifact (any scene) is the third encoding
//    shape; it is matched by kind, not name. Mounting one records an `encoding` Episode moment, so a
//    later quiz on that Concept is retrieval practice, not premature retrieval. They are never gated.
//    The `editor` is here (audit P1-4): a code exercise (fix_this/predict_output/fill_in_blank) is an
//    ENCODING-then-practice shape — the learner reads + manipulates real code, which encodes — so it
//    feeds the gate (a follow-up quiz on the same Concept clears) and is itself never gated.
//  - GATED_INTERACTIVE_PREFABS are pure-assessment widgets (today just `quiz`). The first one mounted
//    against a never-encoded Concept this session is Refused (mayMountInteractive), unless the agent
//    declared it a coupled-pretest. A flashcard is an encoding event (front shown), so it is NOT here;
//    nor is the editor (active manipulation on shown code, not premature retrieval).
// Exported for the encode-before-test refusal's sync test only: the Registrar's refusal reason names
// these prefabs verbatim as "what counts as encoding" (mayMountInteractive), and a set member the
// reason forgets to name would send the agent to a needlessly narrow fix — the test walks this set
// against the reason string so the two can never drift apart.
export const ENCODING_PREFABS: ReadonlySet<string> = new Set([
  "flashcard",
  "worked-example",
  "editor",
]);
const GATED_INTERACTIVE_PREFABS: ReadonlySet<string> = new Set(["quiz"]);

// Prefabs that embed a full Scene (with steps) the learner pages through: the engagement law must
// reach INTO their wrapped Scene at mount, since a `reveal` step inside one is the watched-reveal the
// law governs (the embedded Scene is otherwise invisible to the precondition — props are an opaque
// record on MountArtifact). Each name maps to the prop schema that carries the inner Scene.
const SCENE_EMBEDDING_PREFABS: ReadonlySet<string> = new Set([
  "animation-transport",
  "manipulable-param",
  // The `scene` prefab wraps a full Scene too ({props:{scene}}) — its props are an opaque record on
  // MountArtifact like the transport's, so the engagement law must reach into it the SAME way. It is
  // documented as a still-frame display mount, but nothing stops the agent authoring a reveal-bearing
  // Scene inside it; the renderer's scene-prefab walks gates freely (no gate wired), so a learner could
  // step straight to an un-predicted reveal. Gating the embedded Scene here makes the precondition
  // shape-independent (pedagogy lives in tool preconditions, not the agent's choice of wrapper).
  "scene",
]);

// Parse the embedded Scene out of a scene-embedding prefab's props (schema-first). Returns the inner
// Scene on a valid prop body, undefined on a malformed one (which the Canvas's own schema check then
// Refuses) — pedagogy never throws past the seam, it gates or steps aside.
function embeddedScene(name: string, props: Record<string, unknown>): Scene | undefined {
  if (name === "scene") {
    const parsed = SceneSchema.safeParse((props as { scene?: unknown }).scene);
    return parsed.success ? parsed.data : undefined;
  }
  const schema = name === "animation-transport" ? AnimationTransportProps : ManipulableParamProps;
  const parsed = schema.safeParse(props);
  return parsed.success ? parsed.data.scene : undefined;
}

// The Concept(s) a mount is "against" for the encode-before-test gate (audit §2c): the agent's
// declared `concept` (authoritative — it names what it is teaching), plus the Concepts the artifact's
// own `props.item` links (resolved server-side, so the agent cannot dodge the gate by omitting
// `concept` on a real quiz that carries a proposed Item). A prefab whose `props.item` was never
// proposed links no Concept, so a Concept-less Canvas-mechanics mount resolves to [] and is ungated.
function mountConcepts(
  reg: Registrar,
  declared: string | undefined,
  artifact: MountArtifact,
): string[] {
  const concepts = new Set<string>();
  if (declared) concepts.add(declared);
  if (artifact.kind === "prefab") {
    const item = (artifact.props as { item?: unknown }).item;
    if (typeof item === "string") for (const c of reg.conceptsOfItem(item)) concepts.add(c);
  }
  return [...concepts];
}

// The CanvasOp a committed Canvas-mutating route delivers to a live renderer (design §1). The op
// is built from the route's request + result so it carries exactly what the daemon journaled and
// what the renderer re-drives against its Shell: a `mount` carries the resulting MountState's live
// re-mountable artifact + placement; a `patch` carries the request's JSON-Patch ops (the renderer
// applies the same delta incrementally to its mounted SceneRenderable); a `step` carries the
// MountState's new authoritative step; an `unmount` carries the released handle. Every other method
// returns undefined (no canvas delta). Pure DELIVERY — the daemon stays the source of truth.
function canvasOpFor(method: string, params: unknown, value: unknown): CanvasOp | undefined {
  if (method === "mount") {
    const m = value as MountState;
    if (!m.artifact) return undefined;
    return {
      type: "mount",
      handle: m.handle,
      artifact: m.artifact,
      placement: m.placement,
      // A fresh mount is always at base, but carry MountState.step so the mount op is the one shape
      // both the delta and the late-attach snapshot deliver. Scene-only; undefined for a prefab.
      ...(m.step !== undefined ? { step: m.step } : {}),
    };
  }
  if (method === "patch") {
    const p = params as { handle: string; patch: ScenePatch };
    return { type: "patch", handle: p.handle, patch: p.patch };
  }
  if (method === "advanceStep") {
    const m = value as MountState;
    return { type: "step", handle: m.handle, step: m.step ?? -1 };
  }
  if (method === "unmount") {
    const u = value as { unmounted: string };
    return { type: "unmount", handle: u.unmounted };
  }
  return undefined;
}

// A Subject's stable id from its label (v0.4; ADR-0022): the same label always slugs to the same id, so
// the tutor providing "Rust" again places a new Track under the existing Subject. Mirrors the CLI's
// slugTrack shape (flow.ts), one tier up.
function slugSubject(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `subject:${slug || "untitled"}`;
}

const ROUTES = {
  openTrack: route({
    params: z.object({ id: z.string(), topic: z.string(), session: z.string() }),
    handle: ({ reg }, p) => ok(reg.openTrack(p.id, p.topic, p.session, false)),
  }),
  // `tuitor learn "<topic>"`: create the Track if absent, else reopen it (doc 7 §1 — learn
  // creates-or-reopens), then open the fresh Session this sitting runs in. Reopening an existing
  // Track is not a new Track: the Concept subgraph, Syllabus, and Items persist; only a new
  // Session is born. The CLI mints both ids so they are stable for the Journal.
  learnTrack: route({
    params: z.object({
      track: z.string(),
      topic: z.string(),
      session: z.string(),
      // The opening posture (G1): the CLI verb's intent for this sitting — `ask`→"answer" (a concise
      // answer + a teach-me offer, NO syllabus), `learn`→"teach" (the full curriculum). Optional and
      // additive: an omitted posture defaults to teach (byte-identical with pre-G1 journals). It is
      // stashed for the OPENING Digest only — never a cap on depth (an answer session the learner then
      // says "teach me" to runs the full arc from there).
      posture: SessionPosture.optional(),
    }),
    handle: ({ reg, daemon }, p) => {
      const existed = reg.trackExists(p.track);
      if (!existed) reg.openTrack(p.track, p.topic, p.session, false);
      reg.openSession(p.session, p.track, false);
      // Stash the posture before any event creates the EventDigest, so the opening wake carries it.
      if (p.posture) daemon.setPendingPosture(p.session, p.posture);
      return ok({ track: p.track, session: p.session, reopened: existed });
    },
  }),
  // Bare `tuitor`: resume a Track. The daemon decides warm vs cold against the injected clock
  // and the warm window, opening a fresh Session itself on the cold path. The CLI supplies the
  // candidate new-session id (used only if cold).
  resumeTrack: route({
    params: z.object({ track: z.string(), newSession: z.string() }),
    handle: ({ sessions }, p) => sessions.resume(p.track, p.newSession),
    // A cold resume seeds the fresh Session with a recap composed from due + recent Items
    // (ADR-0027 names "cold-resume seeds" as a restricting load). The plan carries the recap Item
    // ids; resolve their provenance so a poisoned Track's recap restricts the resuming session.
    // A warm restore carries only mount handles (no Item text), so it restricts nothing here.
    restriction: {
      consumed: ({ reg }, value) => {
        const plan = value as { mode?: string; recapItems?: string[] };
        return plan?.mode === "cold" ? provenanceOfIds(reg, plan.recapItems ?? []) : [];
      },
      // The resume request carries no session (the cold path opens one inside the handler); the
      // recap's restriction must land on that freshly-opened Session the plan names.
      subject: (value) => {
        const plan = value as { mode?: string; session?: string };
        return plan?.mode === "cold" ? (plan.session ?? null) : null;
      },
    },
  }),
  openSession: route({
    params: z.object({ id: z.string(), track: z.string() }),
    handle: ({ reg }, p) => ok(reg.openSession(p.id, p.track, false)),
  }),
  closeSession: route({
    params: z.object({ session: z.string() }),
    handle: ({ reg }, p) => ok(reg.closeSession(p.session)),
  }),
  openActivity: route({
    // No `episode`: the Activity always belongs to the session's own Episode (the Registrar defaults
    // it). A caller-supplied episode id could name a non-existent Episode and surface a raw FK error
    // instead of a clean Refusal, and no shipped caller sets one — so it is not accepted at the seam.
    params: z.object({ id: z.string(), session: z.string(), kind: z.string() }),
    handle: ({ reg }, p) => reg.openActivity(p.id, p.session, p.kind),
  }),
  closeActivity: route({
    params: z.object({ id: z.string() }),
    handle: ({ reg }, p) => ok(reg.closeActivity(p.id)),
  }),
  upsertConcept: route({
    params: z.object({
      id: z.string(),
      label: z.string(),
      // Optional: a Concept authored mid-session belongs to the session's own Track, so the tutor
      // need not (and cannot reliably) name the Track slug — it is resolved from the session here.
      // The CLI's syllabus path still passes `track` explicitly; that wins when present.
      track: z.string().optional(),
      prereqs: z.array(z.string()),
      session: z.string(),
    }),
    handle: ({ reg }, p) => {
      const track = p.track ?? reg.trackOfSession(p.session);
      if (!track) {
        return refuseResult(
          "upsertConcept",
          `session ${p.session} has no Track to attach the Concept to`,
        );
      }
      return reg.upsertConcept(p.id, p.label, track, p.prereqs, p.session, false);
    },
  }),
  propose: route({
    params: z.object({ proposal: ItemProposalSchema, session: z.string() }),
    handle: ({ reg }, p) => {
      // Defensive artifactRef validation (closes the offline-review dead-stub door). ArtifactRef.props is
      // a loose z.record on the wire, so a worked-example ref carrying {version:1} (no steps) is accepted
      // and STORED — and offline review re-mounts that ref, hitting the renderer's instant-"done" stub.
      // The live MOUNT route already validates a worked-example's props; the PROPOSE seam is the path the
      // stub actually leaks through, so validate the worked-example ref here too: parse its props against
      // the SAME WorkedExampleComposedProps the mount route uses, then run the empty-steps precondition —
      // so a stub is refused at propose, naming the field, and offline review never re-mounts a dead stub.
      // Scoped to worked-example refs ONLY (the one prefab with a step-walked render that dead-ends on
      // zero steps): every other prefab/scene ref keeps its loose, forward-compatible record untouched —
      // the artifactRef has always been loose metadata, and only this shape carries the dead-stub hazard.
      const ref = p.proposal.artifactRef;
      const refSchema =
        ref.artifact === "prefab" && ref.name === "worked-example"
          ? PREFAB_PROPS_SCHEMAS["worked-example"]
          : undefined;
      if (ref.artifact === "prefab" && ref.name === "worked-example" && refSchema) {
        // The empty case gets the teachable pedagogy Refusal FIRST (mirroring the mount route), ahead of
        // the schema's raw min(1) message — a steps-less worked-example ref is the dead-stub offline review
        // re-mounts, so name the rule, not the Zod error. A present-but-malformed steps array still falls
        // through to the schema's field-level message below.
        const rawSteps = (ref.props as { steps?: unknown }).steps;
        if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
          const we = reg.mayMountWorkedExample(
            (Array.isArray(rawSteps) ? rawSteps : []) as WorkedExampleStep[],
          );
          if (!we.ok) return we;
        }
        const refParsed = refSchema.safeParse(ref.props);
        if (!refParsed.success) {
          return refuseResult(
            "propose",
            `artifactRef prefab "worked-example" props invalid: ${refParsed.error.message} — offline review re-mounts this ref, so fix the named field(s) so it never re-mounts a broken or empty stub`,
          );
        }
      }
      // Struggle-seeded misconception refs must reference the Track's controlled vocabulary
      // (plans/11 §5) — an existing tag, or one minted via mintMisconception. A free-form string
      // is refused with the mint alternative, so the vocabulary never fragments (the same posture
      // the Grader's misconception tags take). The Track comes from the proposal's first Concept
      // link (Concepts are Track-scoped; an Item links ≥1, all in one Track).
      const rawTags = p.proposal.suggestedMisconceptions ?? [];
      // Canonicalize the agent's tag references the SAME way mintMisconception canonicalizes the
      // minted label (bug H4): the daemon owns the identity on both sides, so a propose referencing
      // "Borrow vs Move" resolves to the same stored `borrow_vs_move` the agent minted — a typo or a
      // case/spacing slip never looks like an unknown tag. The stored Item carries the canonical form.
      const tags = rawTags.map(slugMisconception);
      let proposal = p.proposal;
      if (tags.length > 0) {
        const track = proposal.conceptLinks[0]
          ? reg.trackOfConcept(proposal.conceptLinks[0])
          : null;
        if (!track) {
          return refuseResult(
            "propose",
            "suggestedMisconceptions need a Track to validate against, but the proposal links no known Concept",
            [
              {
                method: "upsertConcept",
                description: "link the Item to a Concept in a Track first",
              },
            ],
          );
        }
        const unknown = tags.filter((t) => !reg.misconceptionExists(track, t));
        if (unknown.length > 0) {
          return refuseResult(
            "propose",
            `unknown misconception tag(s) for track ${track}: ${unknown.join(", ")}; tags must reference the Track vocabulary, never free-form strings`,
            [
              {
                method: "mintMisconception",
                description: `mint ${unknown.join(", ")} on track ${track} first, or reference an existing tag`,
              },
            ],
          );
        }
        proposal = { ...proposal, suggestedMisconceptions: tags };
      }
      return reg.propose(proposal, p.session, false);
    },
  }),
  // The direct ratify call carries the full edited Item (doc 6 §1: ratify(item, edits?)).
  // This is the only path an `edited` verdict travels — the item_ratified Signal carries
  // just a diff and so steers here (finding). An `edited` verdict without an edited Item is
  // refused rather than silently keeping the stale body.
  ratify: route({
    params: z.object({
      item: z.string(),
      verdict: z.enum(["kept", "edited", "dropped"]),
      edited: ItemSchema.optional(),
    }),
    handle: ({ reg }, p, session) => {
      if (p.verdict === "edited" && !p.edited) {
        return refuseResult(
          "ratify",
          "an edited verdict requires the full edited Item; none was supplied",
          [{ method: "ratify", description: "supply the edited Item, or use the kept verdict" }],
        );
      }
      return reg.ratify(p.item, p.verdict, p.edited, session);
    },
  }),
  schedule: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.schedule(p.item),
  }),
  record: route({
    params: z.object({ signal: Signal, session: z.string() }),
    handle: ({ reg }, p) => reg.record(p.signal, p.session),
  }),
  // Dispatch-level session-machinery routes (audit §4 candidate D). These touch per-session daemon
  // state the Registrar does not own (the EventDigest, the cost meter, the agent child, the sandbox
  // precompute, the restrictSession apply), so each reaches it through the `daemon` capability bundle.
  // They were once a hand-written if-ladder in dispatch() that silently skipped the route machinery
  // (no callers allowlist, no memory-out seam); as ROUTES entries they go through the one path that
  // validates params, gates the caller, resolves the session, and journals — and replay (ADR-0010)
  // exercises a single routing path for every wire method.
  //
  // restrictSession marks the session Restricted and journals its cause through the Trust module. The
  // apply nests as a savepoint inside handle()'s outer transaction (ADR-0027). Both the renderer paste
  // flow and CLI ingestion reach this over the wire — there is no in-process door.
  restrictSession: route({
    params: RestrictParams,
    handle: ({ trust }, p, _session, req) => {
      trust.applyRestriction(req, p.session, p.cause);
      return ok({ restricted: true });
    },
  }),
  // webSearch (G8): the agent grounds a lesson with web content. The load-bearing act here is the
  // TRUST transition — pulling outside web content into the session RESTRICTS it via the SAME
  // applyRestriction path ingestion uses (RestrictionCause origin "web"): a savepoint inside handle()'s
  // outer transaction, journaled with its cause, idempotent, firing the onRestricted notice exactly
  // once so the persistent RESTRICTED banner shows (ADR-0027). A Restricted session still mounts T2
  // visuals (our trusted code drawing data) and only review-gates a fresh T3 — the mount gate enforces
  // that, not this route. The result carries the restriction verdict back to the model so it knows the
  // session is now Restricted.
  //
  // SCOPE NOTE (G8): pi (checked through 1.10.0) surfaces NO hosted web_search — pi-ai's responses providers convert
  // every tool to a plain function tool (no provider-hosted web_search_preview passthrough), and pi's
  // tool surface (noTools/tools/customTools) is the client-side coding registry only. So there is no
  // clean way to enable a real hosted search this pass, and the spec forbids building a custom fetcher.
  // The trust seam is therefore wired end-to-end and journaled (the durable, load-bearing contract),
  // while the live fetch is deferred: `results` is empty and the result tells the model to ground from
  // its own knowledge. A real backend slots in behind this exact route + tool seam later with no
  // protocol change (RestrictionCause origin "web" already carries it).
  webSearch: route({
    params: WebSearchParams,
    handle: ({ trust }, p, _session, req) => {
      trust.applyRestriction(req, p.session, {
        origin: "web",
        detail: `web search: ${p.query}`,
      });
      return ok({
        restricted: true,
        query: p.query,
        results: [] as { title: string; url: string; snippet: string }[],
        note: "Live web fetch is not yet wired in this build; the session is now Restricted (web origin). Ground this lesson from your own knowledge, and tell the learner if a fact may be out of date.",
      });
    },
  }),
  // Persisted always-trust, per-source-path (ADR-0027 slice 3). The learner vouches for an outside
  // source so the NEXT session ingesting the same path opens Trusted instead of Restricted. ALL THREE
  // are renderer-only (a human act): a malicious file must never be able to mark ITSELF trusted, so the
  // agent — even with a hand-crafted envelope — can never reach these (gated at Dispatch before the
  // handler, like component promotion). The default stays RESTRICTED: a path absent from the table is
  // untrusted. None return text-bearing learner memory (the path is the learner's own decision), so no
  // restriction declaration — reading the list never propagates restriction.
  trustSource: route({
    callers: ["renderer"],
    params: TrustSourceParams,
    handle: ({ trust }, p) => {
      trust.trustSource(p.path);
      return ok({ trusted: true });
    },
  }),
  isSourceTrusted: route({
    callers: ["renderer"],
    params: TrustSourceParams,
    handle: ({ trust }, p) => ok({ trusted: trust.isSourceTrusted(p.path) }),
  }),
  listTrustedSources: route({
    callers: ["renderer"],
    params: z.object({}),
    handle: ({ trust }) => ok({ sources: trust.listTrustedSources() }),
  }),
  forgetTrustedSource: route({
    callers: ["renderer"],
    params: TrustSourceParams,
    handle: ({ trust }, p) => ok({ removed: trust.forgetTrustedSource(p.path) }),
  }),
  // emitEvent feeds one raw UI event into the session's EventDigest and stages any produced Digest to
  // the subscriber (the wake economy). An event with no session has nowhere to coalesce — refuse it.
  emitEvent: route({
    params: EmitEventParams,
    handle: ({ daemon }, p, session) => {
      if (!session)
        return refuseResult("emitEvent", "an event must name its session in the context");
      daemon.ingestEvent(session, p.event);
      return ok({ ingested: true });
    },
  }),
  // setWakePolicy layers per-session wake-policy overrides over the static table (prerequisites §2).
  // An unknown EventKind fails the SetWakePolicyParams parse upstream — a Refusal, never a silent no-op.
  setWakePolicy: route({
    params: SetWakePolicyParams,
    handle: ({ daemon }, p, session) => {
      if (!session)
        return refuseResult("setWakePolicy", "a wake policy override must name its session");
      daemon.setWakePolicy(session, p.overrides);
      return ok({ applied: Object.keys(p.overrides).length });
    },
  }),
  // startAgent spawns and tracks the per-session agent child (ADR-0017, design §2). One agent per
  // session: a second call for a live session is an idempotent no-op. A session-less request has
  // nothing to attach an agent to; a session never opened in the Registrar is refused too (F-STARTAGENT)
  // so a stale/mistyped id can't spawn a stray agent. A daemon with no socket path returns spawned:false.
  startAgent: route({
    params: StartAgentParams,
    handle: ({ daemon }, p, session) => {
      if (!session)
        return refuseResult("startAgent", "an agent must name its session in the context");
      if (!daemon.sessionExists(session))
        return refuseResult(
          "startAgent",
          `session ${session} is not open; open it before starting its agent`,
          [{ method: "openSession", description: "open or learn the session first" }],
        );
      return ok(daemon.startAgent(session, p.adapter));
    },
  }),
  // reportUsage folds one turn's measured usage into the session cumulative and returns the running
  // total (the cost meter). A report with no session has nothing to accumulate onto — refuse it.
  reportUsage: route({
    params: UsageReport,
    handle: ({ daemon }, p, session) => {
      if (!session) return refuseResult("reportUsage", "a usage report must name its session");
      return ok(daemon.reportUsage(session, p));
    },
  }),
  // sessionUsage is the read side of the cost meter — the cumulative the status-bar meter shows. A
  // session-less request reads nothing meaningful — refuse it.
  sessionUsage: route({
    params: z.object({}).passthrough(),
    handle: ({ daemon }, _p, session) => {
      if (!session) return refuseResult("sessionUsage", "a usage read must name its session");
      return ok(daemon.sessionUsage(session));
    },
  }),
  // runCode brokers the QuickJS sandbox (a daemon resource, not learner memory). The run was
  // precomputed BEFORE the transaction (a typed pre-hook; sandbox runs are not transactional) and
  // carries the session's provenance, so reading it back later propagates restriction (ADR-0020). Its
  // absence would mean precompute and the route disagree on what runs — a programming bug, surfaced as
  // an internal error (throw), never a silent re-run.
  runCode: route({
    params: RunRequest,
    handle: ({ daemon }) => {
      const prerun = daemon.prerun();
      if (!prerun) throw new Error("runCode: no precomputed run");
      return ok(prerun);
    },
  }),
  // gradeCodeAttempt: execution-checked grading (roadmap 02 exit criterion 2). The sandbox ran BEFORE
  // the transaction (precomputeRun); this consumes that result and hands the run to the Grader's
  // deterministic strategy, which decides correctness by execution (the run-result→correct decision now
  // lives in grader.ts, not inline here — ADR-0012, audit §4 candidate C). The attempt then records
  // through the Registrar as an ordinary deterministic `attempted` Signal — zero model involvement, and
  // nobody bypasses the Registrar. The grade maps Good/Hard/Again in the Grader. The wake fires from
  // this handler (renderer-caller only).
  gradeCodeAttempt: route({
    params: GradeCodeAttemptParams,
    handle: ({ reg, daemon }, p, session, req) => {
      if (!session) return refuseResult("gradeCodeAttempt", "a code attempt must name its session");
      const item = reg.itemState(p.item);
      if (!item) return refuseResult("gradeCodeAttempt", `no such item ${p.item}`);
      if (item.body.format !== "code_task") {
        return refuseResult(
          "gradeCodeAttempt",
          `item ${p.item} is not a code task; execution grading applies only to code_task Items`,
        );
      }
      const activity = item.body.activity ?? "fix_this";
      // The run is guaranteed precomputed for a valid code Item (precomputeRun builds it from the same
      // body). Its absence means the precompute path and this one disagree on what counts as runnable —
      // a programming bug, not a learner outcome — so throw an internal error rather than silently
      // re-deriving a run and masking the divergence.
      const run = daemon.prerun();
      if (!run) throw new Error(`gradeCodeAttempt: no precomputed run for code item ${p.item}`);
      // The Grader's deterministic strategy reads the run by activity (predict_output → stdout match;
      // fix_this/fill_in_blank → execution-check value) and applies the hint cap. The deterministic
      // strategy never defers, so the GradeReport is always present; `correct` is reported back to the
      // renderer alongside the run, recovered from the rung (Again ⇔ wrong).
      const outcome = grade({
        graderType: "deterministic",
        run,
        activity,
        response: p.response,
        hintsUsed: p.hintsUsed,
      });
      if (!outcome.graded) throw new Error("gradeCodeAttempt: deterministic grade must not defer");
      const correct = outcome.report.fsrsGrade !== "again";
      const signal: Signal = {
        kind: "attempted",
        item: p.item,
        activity: p.activity,
        response: p.response,
        outcome: { adapter: "deterministic", correct },
        hintsUsed: p.hintsUsed,
        context: p.context,
      };
      const recorded = reg.record(signal, session);
      if (!recorded.ok) return recorded;
      // Same wake as a prefab quiz: a learner who just finished a code exercise wakes the agent. The
      // generic record post-block does not run for gradeCodeAttempt (it keys on method === "record"),
      // so this path fires it directly. Renderer-caller only — the gate lives inside emitAnswerWake.
      daemon.emitAnswerWake(session, req.caller, signal);
      return ok({ correct, run });
    },
  }),
  // gradeExtensionAttempt (roadmap 06 "The installed rung"): an attempt graded by an INSTALLED
  // extension's Grader. Mirrors gradeCodeAttempt exactly — resolve the Item, grade through the ONE
  // Grader seam (here the `extension` strategy, routed by graderType to the loader's pure callable),
  // record the result through the Registrar as an ordinary `attempted` Signal, and wake the agent — so
  // an extension grade is indistinguishable downstream from a built-in one. The extension graderType
  // is a route PARAM (the Item's frozen graderType enum is untouched); it is resolved against the
  // loader's grader table, and the Item body.format must be one the extension grader admits, else
  // Refused. The extension grader is deterministic by contract, so its result records under the
  // DETERMINISTIC adapter (collapsed to correctness, with the server-side hint cap applied) — exactly
  // like gradeCodeAttempt, NOT the judged adapter (which would defer the wake and skip the hint cap).
  // Renderer-callable: a learner's attempt, the same answer-wake economy as a quiz.
  gradeExtensionAttempt: route({
    params: GradeExtensionAttemptParams,
    handle: ({ reg, extensions, daemon }, p, session, req) => {
      if (!session) {
        return refuseResult("gradeExtensionAttempt", "an extension attempt must name its session");
      }
      const item = reg.itemState(p.item);
      if (!item) return refuseResult("gradeExtensionAttempt", `no such item ${p.item}`);
      const registered = extensions.graderFor(p.graderType);
      if (!registered) {
        return refuseResult(
          "gradeExtensionAttempt",
          `no installed extension grader "${p.graderType}"; install the extension that contributes it`,
        );
      }
      // The extension grader binds the body formats it declared (the same graderType↔format coupling the
      // built-ins honor): a format the grader does not admit is an incoherent attempt, Refused at the seam.
      if (!registered.bodyFormats.includes(item.body.format)) {
        return refuseResult(
          "gradeExtensionAttempt",
          `extension grader "${p.graderType}" does not admit a ${item.body.format} item`,
        );
      }
      const outcome = grade(
        { graderType: "extension", type: p.graderType, response: p.response, body: item.body },
        extensions.graderLookup(),
      );
      // An extension grader is deterministic by contract (validated at install) — it never defers; a
      // defer here means the extension returned a judged-style defer it is not entitled to, surfaced.
      if (!outcome.graded) {
        throw new Error(`gradeExtensionAttempt: extension grader "${p.graderType}" must not defer`);
      }
      // The extension grader is deterministic, so its result records under the DETERMINISTIC adapter,
      // exactly like gradeCodeAttempt — NOT the judged adapter (judged carries a model verdict and
      // DEFERS the wake to grade-on-reconnect; an extension grade is final, so labeling it judged both
      // dropped the answer-wake and bypassed the hint cap that every built-in deterministic grade
      // applies). We collapse the extension's report to correctness (again ⇔ wrong) and let the
      // Registrar re-derive the grade through the one deterministic policy — which applies the hint cap
      // server-side (a learner who burned hints then matched cannot earn a clean Good). Reported back is
      // that capped grade, so the renderer sees what was actually scheduled.
      const correct = outcome.report.fsrsGrade !== "again";
      const signal: Signal = {
        kind: "attempted",
        item: p.item,
        activity: p.activity,
        response: p.response,
        outcome: { adapter: "deterministic", correct },
        hintsUsed: p.hintsUsed,
        context: p.context,
      };
      const recorded = reg.record(signal, session);
      if (!recorded.ok) return recorded;
      // Same wake as a prefab quiz / a code attempt: a learner who just answered wakes the agent. The
      // deterministic adapter is the one emitAnswerWake ingests (judged defers), so an extension grade
      // is now indistinguishable downstream from a built-in one — the same answer-wake economy as a quiz.
      daemon.emitAnswerWake(session, req.caller, signal);
      // Report the SAME grade the Registrar scheduled: gradeOfOutcome runs the deterministic outcome
      // through the one hint-cap policy, so the renderer sees exactly what was recorded (never an
      // un-capped grade the schedule disagrees with).
      return ok({ grade: gradeOfOutcome(signal.outcome, p.hintsUsed) });
    },
  }),
  mayReveal: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.mayReveal(p.item),
  }),
  nextHintLevel: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => reg.nextHintLevel(p.item),
  }),
  // Syllabus routes (audit P0-3; plans/11 §1). No `callers` restriction — these are agent-callable
  // (the agent authors the lesson arc), and the renderer's syllabus flow drives them too. The params
  // now bind the SHARED schemas (ProposeSyllabusParams/RatifySyllabusParams/ProgressSyllabusParams) the
  // agent tool layer also binds, so the route and the tool reference one source and cannot drift —
  // adopting ProgressSyllabusParams also TIGHTENS `status` from a free-form string to the
  // untouched|in_progress|done enum the SyllabusProgressed signal already names.
  // The agent cannot reliably name the Track slug (the CLI mints it; the agent never sees it), so the
  // supplied `track` is honored only when it is a REAL Track — otherwise we resolve the session's own
  // Track, exactly as upsertConcept/mount do. Without this, a wrong-guess slug hits the syllabus_entries
  // FK and throws an internal error that wedges the cold-open turn (the agent loops re-guessing). The
  // CLI's syllabus flow passes the canonical slug, which exists, so it still wins.
  proposeSyllabus: route({
    params: ProposeSyllabusParams,
    handle: ({ reg }, p, session) => {
      const track = reg.trackExists(p.track) ? p.track : reg.trackOfSession(session);
      if (!track) return refuseResult("proposeSyllabus", `session ${session} has no Track to plan`);
      // The other FK leg: every Concept id must already exist (the agent upserts them first). A
      // wrong/unknown id would otherwise hit the concept_id FK and throw, wedging the turn — refuse
      // cleanly so the agent upserts the missing Concept, then re-proposes.
      const unknown = p.concepts.filter((c) => reg.trackOfConcept(c) === null);
      if (unknown.length > 0) {
        return refuseResult(
          "proposeSyllabus",
          `unknown Concept id(s): ${unknown.join(", ")} — upsertConcept them first, then re-propose`,
        );
      }
      return ok(reg.proposeSyllabus(track, p.concepts, p.session, false));
    },
  }),
  ratifySyllabus: route({
    params: RatifySyllabusParams,
    handle: ({ reg }, p, session) => {
      const track = reg.trackExists(p.track) ? p.track : reg.trackOfSession(session);
      if (!track)
        return refuseResult("ratifySyllabus", `session ${session} has no Track to ratify`);
      return ok(reg.ratifySyllabus(track, p.approved));
    },
  }),
  // progressSyllabus now carries the Registrar's mint-before-done gate (ADR-0005): advancing a
  // Concept to `done` with no attempted linked Item comes back as a structured Refusal steering to
  // mount/propose a retrieval — or to the learner-initiated skip (re-ratify without the Concept) —
  // so the prompt's CHECKPOINT rung is protocol, not politeness. untouched/in_progress are ungated.
  progressSyllabus: route({
    params: ProgressSyllabusParams,
    handle: ({ reg }, p, session) => {
      const track = reg.trackExists(p.track) ? p.track : reg.trackOfSession(session);
      if (!track) return refuseResult("progressSyllabus", `session ${session} has no Track`);
      return reg.progressSyllabus(track, p.concept, p.status);
    },
  }),
  // syllabusState (S2 keep-teaching): the agent reads the AUTHORITATIVE arc + cursor each turn so a
  // topic-sized curriculum survives a context fold and never re-bootstraps (bug H1's churn was the
  // agent forgetting its plan). Returns the ordered ratified+unratified entries, the resolved `current`
  // (first ratified entry not done), and done/total — exactly the OverviewMap's plan + youAreHere. Track
  // resolves like the other curriculum routes (a wrong-guess handle falls back to the session's Track),
  // so it never wedges. The Concept LABELS are text-bearing learner memory, so loading them propagates
  // restriction by Concept id (ADR-0027), like the conceptGraph/recentStruggles reads.
  syllabusState: route({
    params: SyllabusStateParams,
    handle: ({ reg }, p, session) => {
      const track = reg.trackExists(p.track) ? p.track : reg.trackOfSession(session);
      if (!track) return refuseResult("syllabusState", `session ${session} has no Track`);
      return ok(reg.syllabusState(track));
    },
    restriction: {
      consumed: ({ reg }, value) => {
        const v = value as { entries?: { concept: string }[] };
        return provenanceOfConceptIds(
          reg,
          (v.entries ?? []).map((e) => e.concept),
        );
      },
    },
  }),
  // scaffold (S2 fade): the agent reads the server-side scaffolding level for a Concept — full-worked →
  // faded → bare — derived from the FSRS mastery estimate, not re-decided per prompt (expertise
  // reversal). The agent authors at the named level so the fade tracks what the learner has actually
  // mastered. Ids + NUMBERS only (the level + the mastery it came from), so — like the mastery route —
  // NO restriction seam (numbers carry no provenance, ADR-0027). nowMs pins the mastery via the
  // injected clock; absent it uses the request clock.
  scaffold: route({
    params: ScaffoldParams.extend({ nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.scaffold(p.concept, p.nowMs)),
  }),
  // mintMisconception (bug H3/H4): the agent mints a misconception tag into a Track's controlled
  // vocabulary BEFORE proposing an Item that references it — the refusal the propose seam already
  // names finally has a tool to satisfy it, killing the guaranteed failed first-propose round-trip.
  // The daemon owns the slug (H4): it canonicalizes the agent's chosen `label` into a stable `tag`
  // (lowercased, non-alphanumeric runs to `_`), never a raw learner sentence, and echoes the exact
  // tag back so the agent references precisely what it got (closing the loop the refusal opened).
  // `track` is the stable TrackHandle (H2); resolved to the session's Track if it is not a real id,
  // mirroring the Syllabus routes so a wrong-guess handle never hits the FK and wedges the turn.
  mintMisconception: route({
    params: MintMisconceptionParams,
    handle: ({ reg }, p, session) => {
      const track = reg.trackExists(p.track) ? p.track : reg.trackOfSession(session);
      if (!track) {
        return refuseResult("mintMisconception", `session ${session} has no Track to mint against`);
      }
      return ok(reg.mintMisconception(track, p.label, p.description, p.session, false));
    },
  }),
  // Reads that return text-bearing records carry the memory-out restriction seam (ADR-0027):
  // loading an untrusted-origin Item restricts the reading session before any tier logic runs.
  itemState: route({
    params: z.object({ item: z.string() }),
    handle: ({ reg }, p) => ok(reg.itemState(p.item) ?? null),
    restriction: { records: provenanceOfItems },
  }),
  dueReviews: route({
    params: z.object({ nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.dueReviews(p.nowMs)),
    restriction: { records: provenanceOfItems },
  }),
  pendingProposals: route({
    params: z.object({ activityId: z.string() }),
    handle: ({ reg }, p) => ok(reg.pendingProposals(p.activityId)),
    restriction: { records: provenanceOfItems },
  }),
  mastery: route({
    params: z.object({ concept: z.string(), nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.mastery(p.concept, p.nowMs)),
  }),
  // placeTrack (v0.4; ADR-0022): the tutor places its Track under a Subject — the durable domain that
  // groups related Tracks. The Subject id is the slug of the label, so the same label always resolves to
  // the same Subject (how "rust testing" later joins the existing "Rust"). Returns the Subject plus its
  // SIBLING Tracks' Concepts + mastery, so the tutor immediately plans against what it already taught in
  // this domain — reuse, skip covered, resurface decay — without waiting for the next session (the
  // frozen snapshot only lists Subjects; the cross-Track detail rides this result, append-only).
  placeTrack: route({
    params: z.object({ subject: z.string().min(1), session: z.string() }),
    handle: ({ reg }, p) => {
      const track = reg.trackOfSession(p.session);
      if (!track) return refuseResult("placeTrack", `session ${p.session} has no Track to place`);
      const subjectId = slugSubject(p.subject);
      const placed = reg.placeTrackInSubject(track, subjectId, p.subject);
      if (!placed.ok) return placed;
      // The stable opaque TrackHandle (bug H2): the resolved Track id, handed back so the agent
      // threads THIS exact token through every later curriculum route (proposeSyllabus/ratify/
      // progress/upsertConcept/mintMisconception) instead of re-inventing a prose `track` the FK
      // rejects. It is the daemon's id (minted from labels, never raw learner prose — H4), opaque to
      // the agent. Additive over the v0.4 result (subject/label/siblings) — a reader that ignores
      // `handle` still parses; the routes that REQUIRE it are the new binding.
      return ok({
        handle: track,
        subject: subjectId,
        label: p.subject,
        siblings: reg.siblingTrackConcepts(track),
      });
    },
    // The sibling Concept LABELS this returns are text-bearing learner memory from other Tracks in the
    // Subject. If any was authored in a Restricted session (e.g. a Track taught from an ingested PDF),
    // its label reaching the agent must restrict the placing session (ADR-0027) — resolve provenance
    // by Concept id.
    restriction: {
      consumed: ({ reg }, value) => {
        const v = value as { siblings?: { concept: string }[] };
        return provenanceOfConceptIds(
          reg,
          (v.siblings ?? []).map((s) => s.concept),
        );
      },
    },
  }),
  // The Subjects the learner is studying (id + label) — listed in the frozen snapshot so the tutor can
  // place a fresh Track under an existing Subject, and read by the dashboard. A Subject label carries no
  // learner-authored material, so no restriction seam.
  subjects: route({
    params: z.object({}),
    handle: ({ reg }) => ok({ subjects: reg.listSubjects() }),
  }),
  // The home dashboard overview (v0.4; ADR-0022): Subjects → Tracks (Concept count, mastery, due) plus
  // ungrouped Tracks. Read by `tuitor` (no args) to paint the home screen. Numbers + labels only.
  subjectOverview: route({
    params: z.object({ nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p) => ok(reg.subjectOverview(p.nowMs)),
  }),
  // The newest Track to re-enter when `tuitor resume` / `tuitor model` get no arg — a GLOBAL created_ms
  // order so a newer Track under an older Subject is not hidden behind the dashboard's per-Subject order.
  mostRecentTrack: route({
    params: z.object({}),
    handle: ({ reg }) => ok({ track: reg.mostRecentTrack() ?? null }),
  }),
  // The open learner-model screen (D-9; v0.4): every Concept in a Track with mastery + decay numbers +
  // prereq ids, painted by `tuitor model`. The request carries no session, so the read itself has no
  // restriction seam. But the screen is NOT purely display-only: selecting a Concept seeds a session
  // focused on it, which loads that Concept's LABEL into the session — so the SELECT path
  // (resumeConceptLive) resolves the chosen Concept's provenance (conceptProvenance below) and
  // restricts the session if it is untrusted-origin (ADR-0027). `track` is explicit; numbers pinned to
  // nowMs (the injected clock).
  conceptGraph: route({
    params: z.object({
      track: z.string(),
      nowMs: z.number().int().nonnegative().optional(),
    }),
    handle: ({ reg }, p) => ok({ concepts: reg.conceptGraph(p.track, p.nowMs) }),
  }),
  // The provenance of one Concept by id — what the model-screen SELECT path reads before seeding a
  // session focused on that Concept: an untrusted-origin Concept (minted in an ingested session)
  // restricts the focused session (ADR-0027 memory-out). Ids + a flag only; null when the Concept is
  // unknown.
  conceptProvenance: route({
    params: z.object({ concept: z.string() }),
    handle: ({ reg }, p) => ok(reg.provenanceOfConcept(p.concept) ?? null),
  }),
  // The Track's misconception vocabulary for the model screen (plans/11 §5) — label + description, the
  // tags the tutor named. DISPLAY-ONLY, same posture as conceptGraph: descriptions are text, but the
  // screen never loads them into a session, so no restriction seam (mirror subjectOverview).
  listMisconceptions: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => ok({ misconceptions: reg.listMisconceptions(p.track) }),
  }),
  // The Anki export bridge read (v0.4 ecosystem bridge — "ride it, don't build it"): every SCHEDULED,
  // FSRS-backed Item plus the Concept-id -> label map the CLI turns into Anki tags. `track` scopes to
  // one Track, omitted it spans every Track. The CLI consumes this to WRITE A LOCAL FILE the learner
  // asked for — there is ZERO network egress anywhere on this path (local-first invariant: learner
  // data leaves the machine only as the LLM API call; an export is not that). All front/back/tag
  // derivation and the skip-and-count of code_task/explain_back live in export.ts (presentation),
  // never in the daemon. DISPLAY/EXPORT read, same posture as subjectOverview/conceptGraph: it
  // returns text (prompts, bodies, labels) but is NEVER loaded into an agent session (no session in
  // the request), so — like those reads — NO restriction seam (if it ever fed a session, add a
  // `restriction.consumed` over the Item + Concept ids).
  exportItems: route({
    params: z.object({ track: z.string().optional() }),
    handle: ({ reg }, p) => ok(reg.exportItems(p.track)),
  }),
  // forget a Track and everything under it (v0.5 DATA-OWNERSHIP: own your data, local-first). A write
  // that returns ok (the counts removed) or a structured Refusal — a non-existent Track refuses here,
  // NEVER a throw, so the CLI prints a clean one-liner. The Registrar deletes the Track's journal rows
  // (no FK cascade on journal) and the Track row (which cascades concepts/items/sessions/grade_reports)
  // in ONE transaction. The CLI gates the destructive call behind an explicit --yes; without it the CLI
  // runs a dry-run preview off countTrack (the SAME counts forgetTrack deletes), deleting nothing.
  forgetTrack: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.forgetTrack(p.track),
  }),
  // countTrack (v0.5 DATA-OWNERSHIP): the dry-run preview behind `tuitor forget` — the exact counts a
  // forget WOULD remove (concepts/items/sessions), counted by the same key the cascade deletes by, so
  // the preview never undercounts what --yes destroys. Non-mutating; refuses a non-existent Track.
  countTrack: route({
    params: z.object({ track: z.string() }),
    handle: ({ reg }, p) => reg.countTrack(p.track),
  }),
  // exportState (v0.5 DATA-OWNERSHIP): the durable learner rows for a JSONL backup — Tracks, Concepts,
  // scheduled Items, and grade_reports — that the CLI serializes to a LOCAL file the learner named.
  // `track` scopes to one Track, omitted it spans every Track. There is ZERO network egress on this
  // path (local-first: learner data leaves the machine only as the LLM API call; an export is not
  // that). EXPORT/DISPLAY read, same posture as exportItems: it returns text (topics, labels, prompts)
  // but is NEVER loaded into an agent session (no session in the request), so — like exportItems — NO
  // restriction seam (if it ever fed a session, add a `restriction.consumed` over the Item + Concept ids).
  exportState: route({
    params: z.object({ track: z.string().optional() }),
    handle: ({ reg }, p) => ok(reg.exportState(p.track)),
  }),
  // Decay-aware planning (v0.4 exit #3): per-Concept "when does this slip below `threshold` recall?"
  // for a Track, so the tutor opens by resurfacing what is actually fading — citing real numbers, not
  // vibes. The agent reads it at session start (the wake `nowMs` pins every prediction, byte-stable in
  // the frozen prefix); the renderer/CLI can read it display-only. Track resolution mirrors
  // recentStruggles: an explicit `track` wins (the renderer/CLI screen path), else the context
  // session's Track (the agent path); a sessionless, trackless request yields an empty forecast, never
  // a crash. CONCEPT IDS + NUMBERS only — no label/text — so, exactly like the mastery route, there is
  // NO restriction seam: numbers and ids carry no restriction (ADR-0027; numbers clean).
  decayForecast: route({
    params: z.object({
      track: z.string().optional(),
      threshold: z.number().gt(0).lte(1).optional(),
      nowMs: z.number().int().nonnegative().optional(),
    }),
    handle: ({ reg }, p, session) => {
      const track = p.track ?? (session ? reg.trackOfSession(session) : null);
      return ok({ forecast: track ? reg.decayForecast(track, p.threshold, p.nowMs) : [] });
    },
  }),
  // interleaveDue (Phase 5a; the retrieval-transfer-ceiling fix): the EARLIER ratified Concepts in the
  // Track that have due reviews right now, so the agent can weave a quick retrieval of earlier material
  // into the current lesson (interleaving + spacing beats blocked practice). Pedagogy as a server-side
  // read — the candidates come from the ratified arc's cursor + live FSRS due state, not a prompt claim.
  // `track` defaults to the session's Track (like decayForecast). Concept ids + NUMBERS only, so no
  // restriction seam (mirrors decayForecast). Empty when nothing earlier is due.
  interleaveDue: route({
    params: InterleaveDueParams.extend({ nowMs: z.number().int().nonnegative().optional() }),
    handle: ({ reg }, p, session) => {
      const track = p.track ?? (session ? reg.trackOfSession(session) : null);
      return ok({ interleave: track ? reg.interleaveDue(track, p.nowMs) : [] });
    },
  }),
  // recentStruggles (v0.4b; ADR-0018): the episodic-memory read the tutor takes at a returning Track's
  // open — the Items in this Track the learner recently got WRONG (again) or only barely right (hard),
  // so it REVISITS instead of re-teaching from zero. Scoped to the session's Track; a sessionless or
  // Review session (no Track) yields an empty list, never a crash. The struggle prompts are
  // text-bearing learner-memory, so loading them propagates restriction by Item id (ADR-0027) exactly
  // like dueReviews/recentItems — an untrusted-origin struggle restricts the reading session before it
  // reaches the tutor's frozen prefix.
  recentStruggles: route({
    params: z.object({ session: z.string() }),
    handle: ({ reg }, p) => {
      const track = reg.trackOfSession(p.session);
      return ok({ struggles: track ? reg.recentStruggles(track) : [] });
    },
    restriction: {
      consumed: ({ reg }, value) => {
        const v = value as { struggles?: { item: string }[] };
        return provenanceOfIds(
          reg,
          (v.struggles ?? []).map((s) => s.item),
        );
      },
    },
  }),
  // Offloading-health metrics (v0.2; roadmap 02 §5, doc 8/D-9). `tuitor stats` reads this. Returns
  // plain numbers + window metadata; no text-bearing record, so no restriction seam. `track` scopes to one
  // Track (null = all); the window is [windowFromMs (null = all time), nowMs (the injected clock)].
  offloadingMetrics: route({
    params: z.object({
      track: z.string().nullish(),
      windowFromMs: z.number().int().nonnegative().nullish(),
      nowMs: z.number().int().nonnegative().optional(),
    }),
    handle: ({ reg }, p) =>
      ok(reg.offloadingMetrics(p.nowMs, p.windowFromMs ?? null, p.track ?? null)),
  }),
  // The longitudinal learning-outcome signal (Phase 5b/5c; doc 8/D-9). `tuitor stats` reads this
  // alongside offloadingMetrics: N-day retention of taught Items + the unassisted-success delta over
  // time — the EVIDENCE that the friction is making the learner stronger. Plain numbers + counts, no
  // text-bearing record, so no restriction seam (mirrors offloadingMetrics). `track` scopes to one
  // Track (null = all); `nowMs` (the injected clock) drives the live retrievability.
  retentionTrend: route({
    params: z.object({
      track: z.string().nullish(),
      nowMs: z.number().int().nonnegative().optional(),
    }),
    handle: ({ reg }, p) => ok(reg.retentionTrend(p.nowMs, p.track ?? null)),
  }),
  // --- Canvas (doc 6 §2). The single mount door over the Artifact union. The mount-gate restriction
  // check (the Trust module, ADR-0027) is a *precondition of mount*, evaluated here before the Canvas
  // ever sees the artifact (CONTEXT: "restriction is checked at Dispatch, before any Tier logic
  // runs"). v0.3 makes it RUNG-AWARE (prereqs §4; ADR-0019/0027): in a Restricted session, a
  // Generated Component mounts only if it is blessed (reviewed at bless, only props supplied), or
  // approved AND the renderer's review-to-unlock cleared it for THIS session (the in-memory approval
  // envelope, ADR-0019 dec 3: approve every component every time). A fresh quarantined component with
  // neither is Refused with the review-to-unlock alternative. A Trusted session mounts any kind —
  // quarantined T3 is normal there. Prefabs and Scenes are data, always allowed.
  mount: route({
    params: z.object({
      handle: z.string(),
      artifact: MountArtifact,
      placement: Placement.default("flow"),
      // The Concept this mount teaches/tests (audit P0-1; pre-v1 audit §2c). Optional and additive:
      // the agent declares it so the encode-before-test gate is Concept-scoped (an encoding moment on
      // Concept A must not unlock a cold quiz on Concept B). Absent → the gate falls back to the
      // Concept(s) the artifact's own `props.item` links (resolved server-side), so a real quiz still
      // cannot dodge the gate by omitting it; a Concept-less mechanics mount is simply ungated.
      concept: z.string().optional(),
      // The agent's declaration that this interactive mount is a legitimate COUPLED-PRETEST — a
      // prequestion authored together with its answer-bearing instruction + corrective feedback as one
      // unit (audit §2c), the only cold-question shape the science admits. It bypasses the encode-
      // before-test gate (a standalone cold quiz does not). Defaults false: the safe shape is gated.
      coupledPretest: z.boolean().default(false),
    }),
    handle: ({ reg, canvas, library, approvals, pushReviewComponent, trust }, p, session) => {
      let artifact = p.artifact;
      // `overlay` is render-deferred in v0.1 (Shell.place/mountScene/mountComponent reject it) — the
      // renderer floors it to a card so the live session survives, but the honest steer is a Refusal
      // here: the agent learns the placement is unsupported instead of seeing its mount silently
      // degrade. Checked before any Tier logic, like the restriction gate (pedagogy/capability are
      // preconditions of mount). flow/pinned/focus all render.
      if (p.placement === "overlay") {
        return refuseResult(
          "mount",
          'placement "overlay" is render-deferred in v0.1 — use "flow" (inline), "pinned" (footer), or "focus" (full-terminal takeover)',
        );
      }
      // Prefab props validation (mount-props deepening). MountArtifact carries prefab props as an opaque
      // record, so until here the daemon validated the envelope + pedagogy but never the prefab's OWN
      // props — the renderer was the only place props met their schema, and on failure it floored to a
      // card the agent never saw. That broke the feedback loop: a schema-invalid mount returned `ok`,
      // then the learner saw a render error the agent could not self-correct. Validate here, FIRST (after
      // overlay, before the encode/engagement preconditions), against the SAME schema objects the
      // renderer's registry binds (PREFAB_PROPS_SCHEMAS), so every later precondition operates on
      // validated props and the agent gets an actionable Refusal naming the field instead of a silent
      // floor. Pedagogy/validation is a precondition returning a Refusal, never a thrown exception.
      if (artifact.kind === "prefab") {
        const schema = PREFAB_PROPS_SCHEMAS[artifact.name];
        if (!schema) {
          return refuseResult(
            "mount",
            `unknown prefab "${artifact.name}" — known prefabs: ${Object.keys(PREFAB_PROPS_SCHEMAS).join(", ")}`,
          );
        }
        // Empty-worked-example precondition (live-dogfood BUG 3) — the pedagogy rule OWNS the empty case,
        // not the schema's incidental min(1) message. Run it BEFORE the schema parse so a steps-less
        // worked-example gets the teachable Registrar Refusal ("pedagogically void… author at least one
        // step") instead of a raw Zod "Too small" string the agent cannot act on, sited with the other
        // mount preconditions (mayMountInteractive / mayMountTeachingScene below). Read `steps`
        // defensively from the unvalidated record: only the fully-empty/missing-array case is pre-empted
        // here; a present-but-malformed steps array still falls through to the schema's field-level message.
        if (artifact.name === "worked-example") {
          const rawSteps = (artifact.props as { steps?: unknown }).steps;
          if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
            const we = reg.mayMountWorkedExample(
              (Array.isArray(rawSteps) ? rawSteps : []) as WorkedExampleStep[],
            );
            if (!we.ok) return we;
          }
        }
        const parsed = schema.safeParse(artifact.props);
        if (!parsed.success) {
          return refuseResult(
            "mount",
            `prefab "${artifact.name}" props invalid: ${parsed.error.message} — fix the named field(s) and re-mount`,
          );
        }
      }
      // Encode-before-test gate (audit P0-1; pre-v1 audit §2c): a pure-assessment prefab (today `quiz`)
      // mounted against a Concept with NO prior encoding moment this session is premature retrieval, not
      // retrieval practice — Refused with the encode-first / coupled-pretest alternatives, the way
      // mayReveal Refuses a reveal with no prior attempt. A coupled-pretest the agent authored as one
      // unit passes (it carries its own answer-bearing instruction). The gate runs BEFORE the Canvas
      // ever sees the artifact, like the restriction check — pedagogy is a precondition of mount (ADR-0005).
      if (
        artifact.kind === "prefab" &&
        GATED_INTERACTIVE_PREFABS.has(artifact.name) &&
        !p.coupledPretest
      ) {
        const gate = reg.mayMountInteractive(session, mountConcepts(reg, p.concept, artifact));
        if (!gate.ok) return gate;
      }
      // Engagement law (S2; ADR-0005 extended): a teaching scene whose `reveal` step is not guarded by a
      // prior prediction gate is a watched reveal — the weakest teaching mode — and is Refused here, a
      // precondition of mount like the encode-before-test gate above. Runs only for scenes that DECLARE
      // a reveal step; ungated display scenes pass untouched (pedagogy is a precondition, not a prompt).
      if (artifact.kind === "scene") {
        const engage = reg.mayMountTeachingScene(artifact.scene);
        if (!engage.ok) return engage;
      }
      // The engagement law also governs a Scene wrapped in a transport/manipulable prefab: those
      // prefabs embed a full Scene (with steps) the learner pages through, so a `reveal` step inside
      // one is exactly the watched-reveal the law forbids — yet MountArtifact validates prefab props
      // as an opaque record, so the inner Scene is never parsed here and mayMountTeachingScene would
      // never see it. Parse the embedded Scene out of the validated props (schema-first: validate the
      // prop body, then gate) and run the SAME precondition on it. A malformed prop body falls through
      // un-gated to the Canvas, which Refuses it on its own schema check — we never throw past the seam.
      if (artifact.kind === "prefab" && SCENE_EMBEDDING_PREFABS.has(artifact.name)) {
        const inner = embeddedScene(artifact.name, artifact.props);
        if (inner) {
          const engage = reg.mayMountTeachingScene(inner);
          if (!engage.ok) return engage;
        }
      }
      // Capability-vs-rung gate at mount too (M3; roadmap 06 "The installed rung"): a
      // generated_component artifact carrying a manifest that requests a capability beyond "none" is
      // Refused UNLESS the artifact is at the `installed` rung — the only rung that grants a capability,
      // and only through the deliberate-install trust act. The check keys on the artifact's STORED rung
      // (by its name@version id), not the manifest's self-claim, so a manifest smuggled onto the mount
      // artifact can never grant itself a capability the agent's stored row does not hold.
      if (artifact.kind === "generated_component" && artifact.manifest) {
        const rung = library.rungOf(`${artifact.name}@${artifact.version}`);
        const cap = disallowedCapability(artifact.manifest, rung);
        if (cap) {
          return refuseResult(
            "mount",
            `the component manifest requests capability "${cap}", which requires the installed rung; only an installed-rung extension (deliberately installed, ADR-0014/0019) may carry capabilities — a generated component may mount only capabilities:["none"] or []`,
          );
        }
      }
      // The stored-row attach (the live T3 fix, restructured after adversarial review): the real agent
      // flow mounts a generated component by name@version ONLY — generateComponent returns
      // {id,name,version,rung}, never the source, so the agent cannot (and must not) re-send it.
      // Resolve the stored row BEFORE the trust decision, for three reasons the review surfaced:
      //   1. the Restricted review-to-unlock pane must show the REAL stored source (a name-only mount
      //      used to push "" — the human reviewed nothing and the unlock could never complete);
      //   2. the renderer's mount seam needs source AND manifest, so both are attached;
      //   3. the Trusted path must see the stored row's PROVENANCE (tainted birth session) instead of
      //      silently executing it — the critical taint-bypass finding.
      // An inline-source mount (a test, or an agent re-sending its own text) skips the lookup and
      // behaves exactly as before. A name with nothing stored is Refused (an honest steer: generate it
      // first).
      // Keyed on a MISSING source only: an inline-source mount (a test, or an agent re-sending its own
      // text) is this session's own authorship — it skips the lookup and behaves exactly as before,
      // manifest or not. The provenance concern is exclusive to the attach path, where the agent mounts
      // code it has never seen.
      let storedTaintedOrigin = false;
      if (artifact.kind === "generated_component" && artifact.source === undefined) {
        const id = `${artifact.name}@${artifact.version}`;
        const stored = library.get(id);
        if (!stored) {
          return refuseResult(
            "mount",
            `no component ${id} in the library — generate it (searchComponents, then generateComponent) before mounting`,
          );
        }
        artifact = {
          ...artifact,
          source: stored.source,
          // The STORED manifest unconditionally, never the artifact's: a name-only mount is the
          // stored identity, and honoring a rider manifest would let the agent weaken the very
          // propsSchema the props check below verifies against (review finding) — the reviewed row
          // substitutes whole, exactly as the Restricted blessed branch does.
          manifest: stored.manifest,
        };
        storedTaintedOrigin = stored.tainted;
      }
      // Generated-component props accident-check (live finding: a stored component rendered a blue
      // "undefined" — the mount's props were missing a field the component's own code prints raw).
      // Prefab props met their Zod schema above; a generated component's props meet the manifest's
      // propsSchema here. Sited AFTER the stored-row attach so a name-only mount is checked against
      // the STORED manifest (the schema the agent never re-sends and cannot weaken on the artifact),
      // while an inline-source mount — the session's own authorship — is checked against the
      // manifest it carries, if any. Mechanical JSON-Schema SUBSET only (props-check.ts): a missing
      // required prop or a declared prop with the wrong primitive type Refuses, naming every
      // offending field and its expected shape; anything beyond the subset (nested objects' inner
      // shapes, union types, enums, …) passes UNCHECKED — accident prevention like the import scan,
      // NEVER a security boundary (ADR-0006; the boundary is human review — a manifest can lie).
      // No manifest at all (an old row, or an inline mount without one) passes: the check is
      // additive and must never brick a mount that worked yesterday. Runs BEFORE the trust gate so
      // a Restricted session's review pane is never pushed for a mount that would be Refused on
      // props anyway.
      if (artifact.kind === "generated_component" && artifact.manifest) {
        const problems = propsSchemaProblems(artifact.manifest.propsSchema, artifact.props ?? {});
        if (problems.length > 0) {
          return refuseResult(
            "mount",
            `generated component ${artifact.name}@${artifact.version} props do not match its manifest's propsSchema: ${problems
              .map((p) => p.problem)
              .join("; ")} — fix the named field(s) and re-mount`,
          );
        }
      }
      // The mount-gate trust check (ADR-0019/0020/0027): the review decision runs when the SESSION is
      // Restricted (the classic gate) — or when a TRUSTED session mounts a stored component whose birth
      // session was Restricted (tainted origin): unreviewed code from a poisoned ingest must not ride
      // into a later clean session under an innocent name@version. The decision is identical either way
      // (blessed/installed substitute the human-reviewed row and pass — the review at bless IS the
      // boundary, ADR-0019; anything else needs this-session review-to-unlock, and the pane now shows
      // the stored source attached above). The whole trust decision lives in the Trust module; here we
      // only consult it and either mount the verdict's artifact or return its Refusal.
      if (
        artifact.kind === "generated_component" &&
        (trust.isRestricted(session) || storedTaintedOrigin)
      ) {
        const verdict = trust.mayMountRestricted(
          session,
          artifact,
          {
            library,
            approvals,
            pushReviewComponent,
            refuse: refuseResult,
          },
          trust.isRestricted(session) ? "restricted-session" : "tainted-origin",
        );
        if (!verdict.ok) return verdict.refusal;
        artifact = verdict.artifact;
      }
      const mounted = canvas.mount(session, p.handle, artifact, p.placement);
      // Record the encoding event AFTER a successful mount of an encoding artifact — a Scene (any kind),
      // a worked-example, or a flashcard (front shown). This is what a later quiz on the same Concept
      // reads to clear the encode-before-test gate (audit P0-1). Only on success: a Refused/clobbered
      // mount never encoded anything. The Concept(s) come from the agent's declaration plus the
      // artifact's own Item links (mountConcepts), so encoding is scoped to what was actually shown.
      if (
        mounted.ok &&
        (artifact.kind === "scene" ||
          (artifact.kind === "prefab" && ENCODING_PREFABS.has(artifact.name)))
      ) {
        const concepts = mountConcepts(reg, p.concept, artifact);
        if (concepts.length === 0) reg.recordEncoding(session, null);
        else for (const c of concepts) reg.recordEncoding(session, c);
      }
      return mounted;
    },
  }),
  // search_components (v0.3 prereqs §6): the agent's reuse-before-generate precondition (ADR-0005
  // posture). Returns blessed/installed components matched by description — manifest+snapshot data,
  // NEVER source (get_component is the same: source crossing the agent seam is a separate, deliberate
  // act). Substring search today (no embedding egress — local-first; vec0 wired, population deferred).
  searchComponents: route({
    params: z.object({
      query: z.string().default(""),
      limit: z.number().int().positive().optional(),
    }),
    handle: ({ library }, p) => ok(library.search(p.query, p.limit)),
  }),
  // get_component (v0.3 prereqs §6): the manifest + bless thumbnail for one component, NOT its source.
  // Unknown id Refuses (steer the agent, never a silent null).
  getComponent: route({
    params: z.object({ id: z.string() }),
    handle: ({ library }, p) => {
      const c = library.get(p.id);
      if (!c) {
        return refuseResult("getComponent", `no component ${p.id} in the library`, [
          {
            method: "searchComponents",
            description: "search the blessed library for a component to reuse",
          },
        ]);
      }
      return ok({
        id: c.id,
        name: c.name,
        version: c.version,
        rung: c.rung,
        manifest: c.manifest,
        ...(c.snapshot ? { snapshot: c.snapshot } : {}),
      });
    },
  }),
  // recordComponentMount (v0.3 prereqs §5): the renderer reports a successful mount; the library bumps
  // the reuse counter the stats command reads. A no-op for an unstored quarantined component.
  recordComponentMount: route({
    params: z.object({ id: z.string() }),
    handle: ({ library }, p) => {
      library.recordMount(p.id);
      return ok({ recorded: p.id });
    },
  }),
  // recordComponentCrash (v0.3 prereqs §5): the renderer's crash supervisor reports a T3 crash; the
  // library bumps the crash counter and demotes blessed→approved past the threshold (excluding it
  // from search until a human re-blesses). `demoted` tells the caller a demotion fired so it reaches
  // the agent's next Digest.
  recordComponentCrash: route({
    params: z.object({ id: z.string() }),
    handle: ({ library }, p) => ok(library.recordCrash(p.id)),
  }),
  // libraryOverview (M4; v0.3 prereqs §5): the reuse metric the library MUST surface before it ships.
  // One row per stored component with its rung + usage/crash counters + bless stamp; `tuitor library`
  // renders it (the reuse metric = usage_count over sessions-since-bless). Plain numbers, no restriction (ids
  // and counts carry none). Any caller may read it — it is a dashboard, like offloadingMetrics.
  libraryOverview: route({
    params: z.object({}),
    handle: ({ library }) => ok({ components: library.overview() }),
  }),
  // approveComponent (v0.3 prereqs §4/§6; ADR-0020 dec 3): the renderer's review-to-unlock, AFTER the
  // user reviewed the source. This IS the quarantined→approved promotion, but session-scoped and
  // IN-MEMORY — it records the `name@version` in this session's approval envelope, never the DB
  // (ADR-0020 dec 3: no approved-hash persistence; approve every component every time). The rung-aware
  // mount check consults the envelope. Dropped at session close, so the next session reviews again.
  approveComponent: route({
    // RENDERER-ONLY (C1/M1; ADR-0019/0020): this IS the human review-to-unlock. The agent has no
    // approveComponent tool, and even a hand-crafted agent envelope is Refused here — only the
    // renderer's review pane, after the user read the source, may add a component to the session's
    // approval envelope. Without this, a Restricted session's agent could self-approve its own fresh
    // quarantined component and mount unreviewed code under the trust ladder.
    callers: ["renderer"],
    // `source` is the EXACT source the renderer's review pane showed the user (C2). It is recorded
    // against the id so the mount check can verify the agent's artifact carries that same reviewed
    // source — an approval unlocks one reviewed source, not the name@version identity. Absent → fall
    // back to the library's stored source (a generated/stored component the user reviewed via
    // componentSource); a Refusal if neither exists (nothing was reviewed, so nothing is approved).
    params: z.object({ name: z.string(), version: z.string(), source: z.string().optional() }),
    handle: ({ approvals, library }, p, session) => {
      const id = `${p.name}@${p.version}`;
      const reviewed = p.source ?? library.get(id)?.source;
      if (reviewed === undefined) {
        return refuseResult(
          "approveComponent",
          `cannot approve ${id}: no reviewed source supplied and none stored — the review-to-unlock must carry the source the user read`,
        );
      }
      approvals(session).set(id, reviewed);
      return ok({ approved: id, session });
    },
  }),
  // generate_component (v0.3 prereqs §3): the agent authors a Generated Component. The flow is
  // static accident scan (Bun.Transpiler.scan import allowlist — ACCIDENT prevention, never a
  // security boundary, ADR-0006) → store at the QUARANTINED rung (the agent authors; only a human
  // climbs the ladder, ADR-0014). The manifest is data parsed without executing the module (ADR-0007),
  // validated by the params schema. A re-author of the same name@version is Refused (bump the version)
  // so a generated component never silently clobbers a row a human may have reviewed. The stored
  // component carries the SESSION's birth provenance (ADR-0027). The agent then mounts it by id; the
  // rung-aware mount check (Trusted session → quarantined mounts; Restricted → needs review) gates it.
  generateComponent: route({
    params: z.object({ source: z.string(), manifest: Manifest }),
    handle: ({ reg, library }, p, session) => {
      // The `ext:` name namespace is RESERVED for the install ceremony's capability artifacts (an
      // installed extension's grader/scene-node/prefab rows are `ext:<name>@<version>`). The agent may
      // never author into it: a collision would let an agent pre-create a quarantined `ext:venn@1.0.0`
      // so a later `tuitor install` of that extension serves the agent's source as installed-rung code
      // (a trust bypass). Refuse the reserved prefix before anything is stored.
      if (p.manifest.name.startsWith("ext:")) {
        return refuseResult(
          "generateComponent",
          `component name "${p.manifest.name}" uses the reserved "ext:" prefix — that namespace belongs to deliberately-installed extensions (tuitor install), never to an agent-authored component; choose a different name`,
        );
      }
      const id = `${p.manifest.name}@${p.manifest.version}`;
      if (library.get(id)) {
        // The refusal steers with the LIBRARY's answer, not a bare "bump the version" (live-dogfood:
        // an agent blindly probed 1.0.1→1.0.4 one refused call at a time). Name every stored version
        // of this name and compute the next FREE one, and lead with the cheaper move the agent kept
        // missing: a stored component needs no re-generation at all — the mount route attaches the
        // stored source when a generated_component artifact arrives by name@version with no source.
        const versions = library
          .overview()
          .filter((c) => c.name === p.manifest.name)
          .map((c) => c.version);
        const next = nextFreeVersion(versions);
        return refuseResult(
          "generateComponent",
          `component ${id} already exists (stored versions of "${p.manifest.name}": ${versions.join(", ")}) — a stored component never needs regenerating: mount it directly by name@version and the daemon attaches its stored source; to author a genuinely NEW revision, ${next ? `use version ${next} (the next free one)` : "pick a version not listed above"} — a generated component never clobbers a reviewed row`,
          [
            {
              method: "mount",
              description: `mount the stored component as-is: {kind:"generated_component", name:"${p.manifest.name}", version:"${p.manifest.version}"} — no source field needed`,
            },
            ...(next
              ? [
                  {
                    method: "generateComponent",
                    description: `re-author under the next free version, ${next}`,
                  },
                ]
              : []),
            {
              method: "searchComponents",
              description: "reuse a blessed component instead of regenerating",
            },
          ],
        );
      }
      // Capability-vs-rung gate (M3; roadmap 06 "The installed rung"): a manifest requesting any
      // capability beyond "none" asks for the `installed` rung — granted ONLY by the deliberate-install
      // trust act, NEVER by an agent-authored component. generateComponent stores at the quarantined
      // rung (rung `undefined` here — the row does not exist yet), so the gate Refuses: the agent can
      // never self-grant a capability. An extension contributes capabilities through `tuitor install`.
      const cap = disallowedCapability(p.manifest, undefined);
      if (cap) {
        return refuseResult(
          "generateComponent",
          `manifest requests capability "${cap}", which requires the installed rung; a Generated Component (authored by the agent) may declare only capabilities:["none"] or [] — capabilities come from a deliberately-installed extension, never self-granted`,
          [
            {
              method: "generateComponent",
              description:
                "re-author with capabilities:[] (a component cannot add tools/prefabs/etc. — that is an extension)",
            },
          ],
        );
      }
      const scan = scanImports(p.source);
      if (!scan.ok) {
        return refuseResult(
          "generateComponent",
          `static accident scan rejected the source: ${scan.reason} (accident prevention, not a security boundary — the real boundary is human review, ADR-0006)`,
          [
            {
              method: "generateComponent",
              description: "re-author importing only the allowed modules",
            },
          ],
        );
      }
      const stored = library.store({
        name: p.manifest.name,
        version: p.manifest.version,
        source: p.source,
        manifest: p.manifest,
        birthSession: session,
        tainted: reg.sessionRestricted(session),
      });
      return ok({ id: stored.id, name: stored.name, version: stored.version, rung: stored.rung });
    },
  }),
  // componentSource (v0.3 prereqs §6/§7): the bless ceremony's source-diff review payload. Returns the
  // full source + manifest + rung for the HUMAN to read before blessing — this is the load-bearing
  // review (ADR-0019), so it deliberately crosses source where the agent's get_component never does.
  // The CLI bless command reads this, shows the diff, and only then calls blessComponent. Unknown id
  // Refuses. NOT an agent route (no agent tool maps to it — promotion and its review are human-only).
  componentSource: route({
    // RENDERER-ONLY (M1): this returns the full SOURCE for the human's load-bearing bless review. The
    // agent's get_component deliberately never crosses source; restricting this route to the renderer
    // closes the leak where a hand-crafted agent envelope could read a component's source by name.
    callers: ["renderer"],
    params: z.object({ id: z.string() }),
    handle: ({ library }, p) => {
      const c = library.get(p.id);
      if (!c) {
        return refuseResult("componentSource", `no component ${p.id} in the library`);
      }
      return ok({
        id: c.id,
        name: c.name,
        version: c.version,
        rung: c.rung,
        source: c.source,
        manifest: c.manifest,
      });
    },
  }),
  // blessComponent (v0.3 prereqs §1/§6/§7; ADR-0014/0019): the bless ceremony's commit step. Promotion
  // is ALWAYS a human act — the CLI shows the source diff (componentSource) and gets the human's y/N
  // FIRST; this route is the post-approval promote. The admission gates are render-dependent (a renderer
  // round-trip, out of the daemon's reach by invariant), so production runs them in the LIVE session and
  // stores the verdict; this route VERIFIES the STORED verdict against the current source (M2) — a
  // missing/failing/stale verdict Refuses, NEVER a silent pass, and no renderer is needed at bless time.
  // When an AdmissionDriver IS injected (tests), it re-runs the gates through it instead. There is NO
  // agent path here (no agent tool maps to it).
  blessComponent: route({
    // RENDERER-ONLY (M1; ADR-0014): promotion to blessed is a HUMAN act, driven only by the CLI bless
    // ceremony (which calls as the renderer). The agent has no bless tool; restricting the route makes
    // that structural, not just a missing-tool convention — a hand-crafted agent envelope is Refused.
    callers: ["renderer"],
    params: z.object({ id: z.string(), snapshot: CellsDetail.optional() }),
    handle: ({ library, admissionDriver }, p) => {
      if (!library.get(p.id)) {
        return refuseResult("blessComponent", `no component ${p.id} in the library`);
      }
      // Injected driver (tests/scripted): re-run the gates now. Otherwise (the shipped binary) verify
      // the admission verdict the live renderer stored — bless is functional with no driver at all.
      const result = admissionDriver
        ? library.promoteToBlessed(p.id, admissionDriver, p.snapshot)
        : library.promoteFromStoredAdmission(p.id, p.snapshot);
      if (!result.passed) {
        return refuseResult("blessComponent", `cannot bless ${p.id}: ${result.detail}`, [
          {
            method: "generateComponent",
            description: "re-author to fix the failing gate, then admit + bless the new version",
          },
        ]);
      }
      return ok({ blessed: p.id, rung: library.rungOf(p.id) });
    },
  }),
  // recordAdmission (M2; v0.3 prereqs §1/§2): the renderer submits an admission-gate verdict it ran
  // through its PluginHost in a LIVE session (the render-dependent gates the daemon cannot run itself).
  // RENDERER-ONLY — only the renderer owns the offscreen render. The verdict is stored keyed to the
  // component's current source so a later `tuitor bless` can verify it without a renderer; a passing
  // verdict also carries the cells thumbnail. NOT an agent route (the agent never admits or promotes).
  recordAdmission: route({
    callers: ["renderer"],
    params: z.object({
      id: z.string(),
      result: z.union([
        z.object({ passed: z.literal(true) }),
        z.object({ passed: z.literal(false), detail: z.string() }),
      ]),
      snapshot: CellsDetail.optional(),
    }),
    handle: ({ library }, p) => {
      if (!library.get(p.id)) {
        return refuseResult("recordAdmission", `no component ${p.id} in the library`);
      }
      library.recordAdmission(p.id, p.result, p.snapshot);
      return ok({ recorded: p.id, passed: p.result.passed });
    },
  }),
  // installExtension (roadmap 06 "The installed rung"; ADR-0014/0019/0021): the deliberate-install
  // trust act. RENDERER-ONLY — installing an extension is a human act exactly like bless (the human ran
  // `tuitor install <dir>`, the CLI showed the manifest + accident-scan summary, the human confirmed),
  // so the agent can NEVER reach this route even with a hand-crafted envelope. The handler validates +
  // accident-scans + persists the install-ledger row and the capability artifacts at the installed rung
  // synchronously (the durable trust landing); the confirm is satisfied by the renderer caller (the
  // human's y already happened in the CLI). It then warms the in-process capability callables off the
  // transaction (loadInstalled, fire-and-forget — degradation lands if a module no longer loads). A
  // malformed/out-of-api-range manifest Refuses loudly. Trust lives in the ledger this writes, NEVER in
  // a dir on disk: there is no auto-discovery path.
  // previewExtension (roadmap 06 "The installed rung"): the NON-MUTATING review payload the install
  // ceremony shows the human BEFORE the trust act. RENDERER-ONLY like installExtension (it reads a
  // human-supplied dir; the agent never reaches it). Validates the manifest + runs the SAME accident
  // scan the install gates on, persisting and importing nothing — so the manifest + scan the CLI shows
  // at the y/N prompt is exactly what installExtension will act on. A malformed/out-of-range/already-
  // installed extension Refuses loudly here, before the human is ever asked to confirm.
  previewExtension: route({
    callers: ["renderer"],
    params: z.object({ path: z.string().min(1) }),
    handle: ({ extensions }, p) => {
      const pre = extensions.preview(p.path);
      if (!pre.ok) return refuseResult("previewExtension", pre.reason);
      return ok({ manifest: pre.manifest, scan: pre.scan });
    },
  }),
  installExtension: route({
    callers: ["renderer"],
    params: z.object({ path: z.string().min(1) }),
    handle: ({ extensions }, p) => {
      // The renderer caller IS the human's deliberate confirm (the CLI showed + asked y/N first), so the
      // daemon-side confirm accepts. The accident-scan summary still flows back in the result for the
      // record. The route gate (callers:['renderer']) is what makes this a human-only act structurally.
      const result = extensions.installSync(p.path, () => true);
      if (!result.ok) {
        return refuseResult("installExtension", result.reason);
      }
      // Warm the just-installed extension's in-process capability callables off the transaction; the
      // durable installed-rung rows are already written, so a slow/failed import never blocks or rolls
      // back the install (degradation lands — a module that won't load is logged, not fatal).
      void extensions.warm(result.extension.id);
      return ok({ extension: result.extension });
    },
  }),
  // listExtensions (roadmap 06): the install ledger for `tuitor extensions --list`. A read of the
  // human's prior install trust acts; any caller may read it (it carries no source, only the ledger).
  listExtensions: route({
    params: z.object({}),
    handle: ({ extensions }) => ok({ extensions: extensions.list() }),
  }),
  // enabledSceneNodes (roadmap 06 "The installed rung"): the enabled extensions' scene-node SOURCE +
  // export names, so the renderer PROCESS can register them at session start (registerExtensionSceneNodes).
  // RENDERER-ONLY — it returns installed-rung SOURCE (the human's reviewed, vouched-for code), so it is
  // restricted exactly like componentSource: an agent envelope can never read an extension's source by
  // this route. The renderer imports each via the same `data:`-URL load path a Generated Component
  // crosses; an absent/disabled extension simply isn't in the list, so its node type degrades to the
  // outline floor (the ladder always lands). Carries no live state — a plain read of the install ledger.
  enabledSceneNodes: route({
    callers: ["renderer"],
    params: z.object({}),
    handle: ({ extensions }) => ok({ sceneNodes: extensions.enabledSceneNodeSources() }),
  }),
  patch: route({
    params: z.object({ handle: z.string(), patch: ScenePatch }),
    handle: ({ canvas }, p, session) => canvas.patch(session, p.handle, p.patch),
  }),
  // Advance (or rewind) a mounted Scene walkthrough, gate-enforced (ADR-0005 extended to Scenes;
  // v0.2 gate steps). The daemon is authoritative over step position: the renderer's next/prev
  // round-trips here. Backward is always permitted; a forward move that crosses a gate step whose
  // linked Item has no attempt returns the Registrar's Refusal naming that Item. The Registrar's
  // mayAdvanceGate is the gate rule — passed to the Canvas so the pedagogy check lives in one
  // place and the Canvas stays pure mount mechanics. A gate may reference a proposed Item;
  // mayAdvanceGate checks only the attempt, never ratification (ratification gates scheduling).
  advanceStep: route({
    params: z.object({ handle: z.string(), to: z.number().int().min(-1) }),
    handle: ({ reg, canvas }, p, session) =>
      canvas.advanceStep(session, p.handle, p.to, (item) => reg.mayAdvanceGate(item)),
  }),
  unmount: route({
    params: z.object({ handle: z.string() }),
    handle: ({ canvas }, p, session) => canvas.unmount(session, p.handle),
  }),
  // snapshot (doc 6 §2; v0.3 prereqs §3/§7): the semantic echo by default; `detail: "cells"` also
  // returns the live char-cell grid the renderer last pushed via requestCells (absent if none was —
  // the daemon never captures the live buffer itself). The param is optional; absent means semantic.
  snapshot: route({
    params: SnapshotParams,
    handle: ({ canvas }, p, session) => canvas.snapshot(session, p.detail),
  }),
  // requestCells (v0.3 prereqs §3/§7): the renderer-caller route that carries the live cell grid INTO
  // the daemon. The live CliRenderer has no daemon-side frame buffer (the daemon never sits in the
  // render loop), so the round-trip is inverted — the renderer serializes its currentRenderBuffer and
  // pushes it here; the daemon stores it and the next `snapshot(detail: "cells")` serves it back. Pure
  // delivery of geometry the renderer owns; never a source of truth (the daemon stays authoritative
  // over mount state — cells are a render echo, like a canvas push in reverse).
  requestCells: route({
    params: RequestCellsParams,
    handle: ({ canvas }, p, session) => {
      canvas.setCells(session, p.cells);
      return ok({ stored: true });
    },
  }),
  // --- Conductor (doc 6 §8). The offline review driver: no agent process is involved, the
  // renderer drives it through these four calls. `startReview` builds the interleaved due
  // queue, `next` mounts the next Item via the Canvas, `submit` grades it (or queues a judged
  // Item), `finish` composes the exit ticket and closes the session.
  startReview: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.startReview(session),
    // ADR-0027 names "review judging" as a restricting load. startReview returns only a count, but
    // the session has consumed the full due queue the Conductor armed — restrict from its Items.
    restriction: {
      consumed: ({ conductor }, _value, session) => conductor.queueProvenance(session),
    },
  }),
  // The cold-resume recap quiz (ADR-0013): the same review driver, seeded from the recap queue
  // (due + recent) instead of the full due queue. `next`/`submit`/`finish` drive it identically.
  // An empty recap (no eligible Items) starts a clean empty review — `next` returns done at once.
  // The recap is Track-scoped to the resuming Session's Track (CONTEXT: cold resume re-enters a
  // Track), so a multi-Track learner's recap never leaks Items from another Track. The cross-
  // Track Review session is the separate `startReview` entry, which stays unscoped.
  startRecap: route({
    params: z.object({ want: z.number().int().nonnegative().default(RECAP_WANT) }),
    handle: ({ reg, conductor }, p, session) =>
      conductor.startReview(
        session,
        conductor.recapQueue(p.want, reg.trackOfSession(session) ?? undefined),
      ),
    // The cold-resume recap seeds the session with text-bearing Items (ADR-0027). Restrict from
    // the armed recap queue, not the count startReview returns.
    restriction: {
      consumed: ({ conductor }, _value, session) => conductor.queueProvenance(session),
    },
  }),
  reviewNext: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.next(session),
    // next() mounts an Item's stored artifact and returns its prompt text — a memory-out load
    // for an untrusted-born Item (ADR-0027). Restrict from the Item just served.
    restriction: {
      consumed: ({ reg }, value) => {
        const step = value as { done?: boolean; item?: string };
        return step?.done === false && step.item ? provenanceOfIds(reg, [step.item]) : [];
      },
    },
  }),
  reviewSubmit: route({
    params: z.object({ signal: Signal }),
    handle: ({ conductor }, p, session) => conductor.submit(session, p.signal),
  }),
  reviewFinish: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.finish(session),
    // The exit ticket names the Items reviewed this sitting (text the session surfaces at
    // close). Resolve their provenance so an untrusted-origin Item restricts the closing session.
    restriction: {
      consumed: ({ reg }, value) => {
        const ticket = value as { items?: string[] };
        return provenanceOfIds(reg, ticket?.items ?? []);
      },
    },
  }),
  // Close a lesson Session with its exit ticket (roadmap 01): the Conductor composes the ticket
  // from this sitting's newly-ratified Items and closes the Session. The renderer mounts the
  // returned ticket as a quiz at session close. The review-session close is reviewFinish.
  closeSessionWithTicket: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => conductor.closeSessionWithTicket(session),
    // The lesson-close exit ticket names the Items newly ratified this sitting. They were born
    // in this session, so a Trusted session stays Trusted; but an untrusted-origin Item carried in
    // via an edit would restrict here too — resolve their provenance for completeness (ADR-0027).
    restriction: {
      consumed: ({ reg }, value) => {
        const ticket = value as { items?: string[] };
        return provenanceOfIds(reg, ticket?.items ?? []);
      },
    },
  }),
  // --- Judge (v0.2; prerequisites §3, plans/08). The daemon-side judge drains the Conductor's
  // judge-deferred queue. The `judge`-caller child polls judgeNext, calls its model with the fixed
  // rubric prompt, and submits a JudgeVerdict via judgeSubmit; the daemon grades through the
  // Registrar (above the rubric's confidence floor) or defers to the learner self-grade with the
  // judge's notes (below it). submitExplainBack enqueues a LIVE lesson explain-back onto the same
  // queue; judgeDeferred is the renderer's read of pending defers (with notes) for the self-grade UI.
  judgeNext: route({
    params: z.object({}),
    handle: ({ conductor }) => conductor.judgeNext(),
  }),
  judgeSubmit: route({
    params: z.object({ id: z.number().int().nonnegative(), verdict: JudgeVerdict }),
    handle: ({ conductor }, p) => conductor.judgeSubmit(p.id, p.verdict),
  }),
  // The learner self-grades a deferred-to-learner explain-back (the judge was below confidence): an
  // ordinary self_asserted attempt, with the judge's rationale logged. The renderer drives this from
  // the flashcard self-grade affordance, shown beside the judge's notes.
  judgeSelfGrade: route({
    params: z.object({
      id: z.number().int().nonnegative(),
      selfGrade: z.enum(["again", "hard", "good", "easy"]),
    }),
    handle: ({ conductor }, p) => conductor.judgeSelfGrade(p.id, p.selfGrade),
  }),
  // A live lesson explain-back: the renderer submits the learner's raw explanation; it enqueues for
  // the judge (the same queue the offline review defers onto). No grade here — the judge grades it.
  submitExplainBack: route({
    params: z.object({ item: z.string(), response: z.string(), activity: z.string().optional() }),
    handle: ({ conductor }, p, session) =>
      conductor.enqueueJudge(p.item, session, p.response, p.activity),
  }),
  // The renderer's read of THIS session's pending judge-deferred rows (finding: scoped to the caller's
  // session — a deferred explain-back belongs to the learner who attempted it, so a clean lesson never
  // surfaces or is restricted by an unrelated session's card; the judge's global drain is judgeNext).
  // Every row is text-bearing: the learner's `response` is born in the row's session (and the judge's
  // `notes`, when present, share it), so a row born from an untrusted source re-restricts its own
  // reading session from the moment it is enqueued — before any judge runs (ADR-0027). The restriction
  // is driven from the rows' own tainted+session_id columns, not the notes (null pre-defer), so a
  // reader of its own born-untrusted-but-unjudged row is restricted too.
  judgeDeferred: route({
    params: z.object({}),
    handle: ({ conductor }, _p, session) => ok(conductor.judgeDeferred(session)),
    restriction: {
      consumed: ({ conductor }, _value, session) => conductor.deferredProvenance(session),
    },
  }),
} as const;

function refuseResult(
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): Result<never> {
  return { ok: false, refusal: { refused, reason, permitted } };
}

type Method = keyof typeof ROUTES;

export class Dispatch {
  private readonly db: Database;
  private readonly reg: Registrar;
  private readonly canvas: Canvas;
  private readonly conductor: Conductor;
  private readonly sessions: Sessions;
  private readonly library: ComponentLibrary;
  // The extension loader + installed rung (roadmap 06): discovers + validates + (on the human's
  // confirm at the renderer-only installExtension route) registers extension capabilities at the
  // `installed` rung. loadInstalled() re-registers already-installed ledger rows at startup.
  private readonly extensions: ExtensionRegistry;
  readonly journal: Journal;
  // The Trust module (ADR-0027): the single home for session restriction — provenance resolution,
  // memory-out propagation, the restrictSession apply, and the mount-gate restriction check.
  private readonly trust: Trust;
  private now = 0;
  // The injected randomness source for the in-flight call (ADR-0010): the run_code sandbox seeds
  // its deterministic Date/Math.random from this, so a recorded run replays byte-identically.
  // Falls back to nowMs when the context omits a seed — still deterministic on replay (the
  // recorded request carries the same nowMs).
  private seed = 0;
  // The QuickJS sandbox (v0.2): brokers run_code and execution-checked grading off the main
  // thread behind a WASM boundary. Lazily spawns its worker on first run.
  private readonly sandbox = new Sandbox();
  // The sandbox run precomputed for the in-flight call BEFORE the transaction opened (sandbox runs
  // are not transactional). dispatch() consumes it for runCode / gradeCodeAttempt; undefined for
  // every other method. Set once per handle() and cleared after the transaction.
  private prerun: RunResult | undefined;
  // One EventDigest per session, created lazily on the first event. In-memory like the
  // Canvas's mount state — a session's wake economy is ephemeral; the durable record is the
  // Journal and the Registrar.
  private readonly digesters = new Map<string, EventDigest>();
  // The session's opening posture (G1), set by learnTrack from the verb (`ask`→answer, `learn`→teach)
  // before any event creates the EventDigest. digesterFor stamps it onto the freshly-created digester so
  // the OPENING Digest carries it; cleared on use. In-memory like the digester — ephemeral session state.
  private readonly pendingPosture = new Map<string, SessionPosture>();
  // Per-session cumulative token/cost usage (v0.2 cost meter; prerequisites "cost meter"). In-memory
  // like the EventDigest — a session's running cost is ephemeral session state, and the durable
  // record is the journaled reportUsage calls (the cumulative is recomputable from them). The status
  // bar reads the cumulative; reportUsage folds each turn's report in. Dropped at session close.
  private readonly usage = new Map<string, SessionUsage>();
  // Where a session's Digests go. The server registers a sink when a client subscribes and
  // clears it when that client disconnects.
  private readonly sinks = new Map<string, DigestSink>();
  // Digests produced for a session whose subscriber is not currently attached — held until one
  // subscribes, then flushed in order. This is what makes a wake survive the agent's absence:
  // a Digest produced during the spawn-up window or the respawn gap (ADR-0017) is delivered to
  // the agent as soon as it (re)subscribes, never silently lost. A review session never
  // subscribes, so its Digests queue and are simply discarded when the session ends — correct
  // (doc 6 §8 decision 5). The queue is bounded by one session's wakes; v0.1 sessions are short.
  private readonly pending = new Map<string, Digest[]>();
  // Where a session's Canvas mutations go (live-session loop design §1). The server registers a
  // sink when a live renderer sends a subscribe_canvas frame and clears it on disconnect. Unlike
  // Digests there is no pending queue: a renderer attaching mid-session catches up from the
  // late-attach snapshot (the current mounts), not a replay of every past op, so a mutation with
  // no subscriber is simply dropped — the snapshot it would have produced is already in the mounts.
  private readonly canvasSinks = new Map<string, CanvasSink>();
  // One agent child per live session (ADR-0017, design §2). startAgent spawns and registers it;
  // closeSession and shutdown KILL it. Idempotent — a second startAgent for a live session is a
  // no-op. A review session never starts one (it has no agent). In-memory: the durable record is
  // the journaled startAgent call, and a respawned daemon re-spawns on the next startAgent.
  private readonly agents = new Map<string, AgentHandle>();
  // The single daemon-supervised tuitor-judge child (P1-5; ADR-0017). NOT per-session — the judge
  // polls the daemon-wide deferred-explain-back queue and grades it back through the `judge`-caller
  // door. startJudge spawns it once (idempotent) when a judge is configured; stopAllAgents KILLs it at
  // shutdown. In-memory like the agent handles: a respawned daemon re-spawns it on the next startJudge.
  private judge: AgentHandle | undefined;
  // Set when a configured judge crash-looped and the supervisor gave up (F-GIVEUP): so the loss is
  // OBSERVABLE (judgeDown()) rather than silent, and a future startJudge can respawn (it dropped the
  // dead handle). Cleared on a fresh (re)spawn.
  private judgeGaveUp = false;
  // Session-scoped, IN-MEMORY component approval envelopes (ADR-0019 decision 3: NO approved-hash
  // persistence). Each entry maps the `name@version` ids the renderer's review-to-unlock cleared for
  // that session to the EXACT reviewed source the user saw (C2); the rung-aware mount check reads it so
  // an approved component mounts in a Restricted session only after a per-session review AND only with the
  // reviewed source. Never written to the DB — approve every component every time. Dropped at session
  // close, like the EventDigest/usage maps.
  private readonly componentApprovals = new Map<string, Map<string, string>>();
  // The agent-spawn config seam: the daemon's own socket + data dir, and the supervisor factory
  // (injectable so tests stand a token-free stub in). Undefined fields mean startAgent refuses —
  // a daemon stood up without a socket path (an in-memory test Dispatch) cannot spawn an agent.
  private readonly opts: DispatchOptions;
  // Push-sink deliveries (canvas ops, digests) STAGED during a call and flushed only AFTER the
  // transaction commits (F-COMMIT). A push fired inline would reach the renderer/agent even when a
  // journal-append failure rolls the call back, leaving the client showing a mutation the daemon
  // never durably recorded. Staging them and flushing post-commit means a rolled-back call pushes
  // nothing. Collected per handle(), drained on success, dropped on rollback.
  private pendingPushes: (() => void)[] = [];

  constructor(db: Database, warmWindowMs?: number, options: DispatchOptions = {}) {
    this.db = db;
    this.opts = { ...options, warmWindowMs: options.warmWindowMs ?? warmWindowMs };
    warmWindowMs = this.opts.warmWindowMs;
    // The Registrar's injected clock reads the in-flight request context, so one `nowMs`
    // governs every timestamp a call writes (ADR-0010).
    this.reg = new Registrar(db, () => this.now);
    // The Canvas holds in-memory mount state; it is pure policy/state, the renderer renders.
    this.canvas = new Canvas();
    // The Conductor drives offline review over the same Registrar + Canvas + injected clock;
    // its live queue is in-memory, its judge-deferred queue persists in `db`.
    this.conductor = new Conductor(db, this.reg, this.canvas, () => this.now);
    // The Sessions resume coordinator: the warm/cold decision over the same injected clock and
    // the configurable warm window (default ~4h; ADR-0013).
    this.sessions = new Sessions(
      this.reg,
      this.canvas,
      this.conductor,
      () => this.now,
      warmWindowMs,
    );
    // The component library (v0.3): the stored trust ladder + reuse/crash counters + search the agent
    // calls before generate. loadVec attempts the sqlite-vec extension and degrades gracefully if it is
    // absent (a keyless/extension-less dev box keeps the daemon up; vector search disabled, substring
    // search stands in — no embedding egress regardless, population deferred, local-first).
    this.library = new ComponentLibrary(db, () => this.now, loadVec(db));
    // The extension loader (roadmap 06 "The installed rung"). Re-registers already-installed ledger
    // rows' capabilities at startup — it reads the human's prior install trust acts from the DB, never
    // a dir it finds on disk. Fire-and-forget with logged errors: a missing/broken extension module is
    // skipped (degradation lands — the daemon never crashes on a since-moved extension dir), and the
    // re-registration touches only in-memory tables, so the daemon is usable before it resolves.
    this.extensions = new ExtensionRegistry(db, this.library, () => this.now);
    void this.extensions.loadInstalled();
    this.journal = new Journal(db);
    // The Trust module owns session restriction over the same DB + Registrar + Journal + injected
    // clock — the apply nests as a savepoint inside handle()'s outer transaction (ADR-0027 atomicity).
    // The onRestricted hook stages the plain-English RESTRICTED notice (ADR-0027 slice 3): fired once
    // per session on the first Trusted→Restricted transition, it STAGES a transient `notice` push so
    // the learner sees in-frame why custom widgets paused. Staged (not pushed inline) so a rolled-back
    // restriction delivers nothing, like every other push (F-COMMIT).
    this.trust = new Trust(
      db,
      this.reg,
      this.journal,
      () => this.now,
      (session, cause) => {
        this.pendingPushes.push(() =>
          this.canvasSinks.get(session)?.({
            type: "notice",
            level: "info",
            text: restrictionNotice(cause),
            // PERSISTENT so the indicator survives a focus-placement lesson (which hides the transcript
            // where a one-shot notice line would land, invisibly): the dominant rendering path mounts
            // lessons with `focus`, so a transient line was never seen (dogfood). A pinned badge is.
            persistent: true,
          }),
        );
      },
    );
  }

  // Await the in-process re-registration of every enabled installed extension's capability callables
  // (roadmap 06). The constructor fires loadInstalled() fire-and-forget so the daemon is usable before
  // extension modules import; this lets a caller that needs the callables READY first — the daemon
  // startup before it accepts grade traffic, or a test — await them. Idempotent (loadInstalled clears
  // and re-registers), so a redundant await is safe.
  async loadExtensions(): Promise<void> {
    await this.extensions.loadInstalled();
  }

  // The session's in-memory component-approval map (id → reviewed source), created lazily. The
  // rung-aware mount check and the approveComponent route both read it through here; never persisted
  // (ADR-0019 decision 3).
  private approvalsFor(session: string): Map<string, string> {
    let map = this.componentApprovals.get(session);
    if (!map) {
      map = new Map();
      this.componentApprovals.set(session, map);
    }
    return map;
  }

  // Register (or replace) the Digest sink for a session — the socket front calls this when a
  // client sends a Subscribe frame. Returns an unsubscribe handle the server runs on
  // disconnect, so a dead socket never receives a push. Only the registered sink is replaced,
  // so a re-subscribe (warm-resume after a respawn) cleanly takes over delivery.
  subscribe(session: string, sink: DigestSink): () => void {
    this.sinks.set(session, sink);
    // Flush any wakes produced while no subscriber was attached, in order, so a late- or
    // re-attaching agent never misses a Digest.
    const queued = this.pending.get(session);
    if (queued && queued.length > 0) {
      this.pending.delete(session);
      for (const d of queued) sink(d);
    }
    return () => {
      if (this.sinks.get(session) === sink) this.sinks.delete(session);
    };
  }

  // Register (or replace) the Canvas sink for a session — the socket front calls this on a
  // subscribe_canvas frame, mirroring `subscribe`. LATE ATTACH / warm resume (design §1): first
  // push one `mount` CanvasOp per currently-active mount, in mount order, carrying the live patched
  // artifact (`mount.artifact`, kept in step with patches), so a renderer attaching mid-session
  // catches up; THEN the sink streams deltas. Returns an unsubscribe handle the server runs on
  // disconnect. A re-subscribe (warm resume after a respawn) cleanly takes over delivery.
  subscribeCanvas(session: string, sink: CanvasSink): () => void {
    this.canvasSinks.set(session, sink);
    const snapshot = this.canvas.snapshot(session);
    if (snapshot.ok) {
      for (const m of snapshot.value.mounts) {
        if (m.artifact)
          sink({
            type: "mount",
            handle: m.handle,
            artifact: m.artifact,
            placement: m.placement,
            // Carry the authoritative fold so a re-attaching renderer restores a walked Scene at its
            // current step, not its base (-1). Scene-only; undefined for a prefab (MountState.step).
            ...(m.step !== undefined ? { step: m.step } : {}),
          });
      }
    }
    // Late-attach catch-up for the RESTRICTED notice (ADR-0027 slice 3). On an ingestion entry the
    // session is restricted in runLearn BEFORE the renderer subscribes, so the one-shot notice staged
    // by onRestricted flushed with no sink and was dropped. Re-emit it here so a renderer attaching to
    // an already-Restricted session still sees why. Transient like every notice; origin reconstructed
    // from the stored source path (an ingested file always has one; memory-out/paste do not).
    if (this.reg.sessionRestricted(session)) {
      const sourcePath = this.reg.restrictionSourcePath(session);
      sink({
        type: "notice",
        level: "info",
        text: restrictionNotice({
          origin: sourcePath ? "ingestion" : "memory_out",
          detail: sourcePath ?? "",
          ...(sourcePath ? { sourcePath } : {}),
        }),
        // PERSISTENT (see onRestricted): the late-attach renderer pins it as a badge that survives the
        // focus-placement lesson, instead of a transcript line behind the hidden chrome (dogfood).
        persistent: true,
      });
    }
    return () => {
      if (this.canvasSinks.get(session) === sink) this.canvasSinks.delete(session);
    };
  }

  // The single seam. Takes a raw envelope; a malformed envelope, an unknown caller, an
  // unknown method, or malformed params each return a structured Refusal — never a throw.
  // Every round-trip is journaled with timing from the injected clock.
  //
  // Atomicity (roadmap storage; CONTEXT line 162: "records it in one transaction"): the state
  // mutation and the journal row that records it commit or roll back together. They share one
  // SQLite DB, so the handler's own `db.transaction` (record/ratify/restrict) nests as a savepoint
  // inside this outer transaction — a journal append failure rolls the committed state change
  // back rather than leaving it durable but unjournaled (which would break verification replay,
  // ADR-0010). A journal failure also never throws out of `handle` into the socket callback: it
  // is caught and surfaced as a loud internal-error response (the failure was journaling itself,
  // so this error is not journaled), never a Refusal and never an uncaught throw.
  handle(raw: unknown): DispatchResponse {
    const parsed = DispatchRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return this.bareRefusal(raw, "malformed envelope", parsed.error.message);
    }
    const req = parsed.data;
    this.now = req.context.nowMs;
    this.seed = req.context.seed ?? req.context.nowMs;

    // The transient agent side channels (agentTrace = reasoning trace, THINKING-TRACES; agentTool /
    // agentText = progress chrome, progress-UX design §4) are intercepted HERE, before the transaction
    // and the journal. Each is non-deterministic model output that is NEVER journaled, never stored in
    // the Canvas, never in the EventDigest, and never replayed into a late-attach snapshot — transient
    // renderer chrome pushed STRAIGHT to the session's live canvas sink (mirroring the give-up notice,
    // but as the agent's own forward, not a route result). Returning before the transaction guarantees
    // it leaves no durable trace (local-first: rendered, never stored or egressed beyond the LLM call
    // that produced it; a re-attaching renderer never re-sees a past progress tree). A session with no
    // canvas subscriber drops it, like every push. All three share one handler, differing only in their
    // params schema and the CanvasOp they build (AGENT_SIDE_CHANNELS).
    const sideChannel = AGENT_SIDE_CHANNELS[req.method];
    if (sideChannel) {
      return this.agentSideChannel(req, req.method, sideChannel);
    }

    // Sandbox runs happen BEFORE the DB transaction opens and are passed in (the freeze: sandbox
    // runs are not transactional). A run can block for up to the cycle budget on a runaway, and it
    // does no DB I/O, so holding the write lock across it would be pure contention for nothing. The
    // precomputed result is stashed for dispatch() to consume; it is cleared after, so a non-sandbox
    // call never sees a stale run.
    this.prerun = this.precomputeRun(req);
    // Reset the push staging buffer for this call (F-COMMIT): dispatch()/ingestEvent stage their
    // canvas/digest pushes here; they flush only after the transaction commits.
    this.pendingPushes = [];

    try {
      const response = this.db.transaction(() => {
        const r = this.dispatch(req);
        this.journal.append({
          session: sessionOf(req),
          recordedMs: req.context.nowMs,
          request: req,
          response: r,
        });
        return r;
      })();
      // Committed: now deliver the staged pushes. A rolled-back call throws before reaching here, so
      // its staged pushes are dropped — a renderer/agent never sees a mutation the daemon discarded.
      this.flushPushes();
      return response;
    } catch (e) {
      // The transaction rolled back: any state change and its journal row are both gone, so a
      // failed call leaves no half-committed mutation. Surface the failure loudly as an internal
      // error — never a Refusal — and journal it as a standalone row outside the rolled-back
      // transaction, so the failure is durably recorded (finding) without resurrecting the
      // mutation. A journal-append failure here (the failure being journaling itself) is the one
      // case nothing can record; we still return the error rather than throw into the socket
      // callback, so a single caller never hangs the connection.
      const response = errorResponse(req, `internal error: ${(e as Error).message}`);
      try {
        this.journal.append({
          session: sessionOf(req),
          recordedMs: req.context.nowMs,
          request: req,
          response,
        });
      } catch {}
      return response;
    } finally {
      // Clear the precomputed run so the next (possibly non-sandbox) call never reads a stale one.
      this.prerun = undefined;
      // Drop any staged pushes still here — on the rollback path they were never flushed, so a
      // rolled-back call delivers nothing; on the success path flushPushes already drained them.
      this.pendingPushes = [];
    }
  }

  // Deliver every push staged during the just-committed call (F-COMMIT), in stage order. Runs only
  // after the transaction commits, so a rolled-back call (which throws past this) pushes nothing.
  private flushPushes(): void {
    const staged = this.pendingPushes;
    this.pendingPushes = [];
    for (const push of staged) push();
  }

  private dispatch(req: DispatchRequest): DispatchResponse {
    if (!KNOWN_CALLERS.has(req.caller)) {
      return refusalResponse(req, "unknown caller", `caller ${req.caller} is not recognized`);
    }
    // Every wire method (save the three transient agent* side channels intercepted in handle() before
    // the transaction) is now ONE ROUTES entry (audit §4 candidate D) — the once-special-cased
    // session-machinery methods (restrictSession/emitEvent/setWakePolicy/startAgent/reportUsage/
    // sessionUsage/runCode/gradeCodeAttempt) fold in, reaching the daemon-instance services they need
    // through the `daemon` capability bundle. The sandbox precompute for runCode/gradeCodeAttempt is a
    // typed pre-hook (precomputeRun, run before the transaction); the route just consumes its result.
    const r = ROUTES[req.method as Method] as Route<unknown> | undefined;
    if (!r) {
      return refusalResponse(req, req.method, `unknown method ${req.method}`, [
        { method: "(known)", description: Object.keys(ROUTES).join(", ") },
      ]);
    }
    // Per-method caller allowlist (M1; ADR-0014/0019). A route may restrict which callers it admits —
    // promotion, source review, and review-to-unlock are renderer-only (human acts). A non-admitted
    // caller is Refused here, BEFORE the handler runs, so the agent cannot reach a human-only route
    // even with a hand-crafted envelope (the bare KNOWN_CALLERS gate admits "agent" and is too coarse).
    if (r.callers && !r.callers.includes(req.caller)) {
      return refusalResponse(
        req,
        req.method,
        `caller ${req.caller} may not call ${req.method}; this is a ${r.callers.join("/")}-only route (promotion and source review are human acts, ADR-0014/0019)`,
      );
    }
    const p = r.params.safeParse(req.params);
    if (!p.success) {
      // A raw Zod dump names paths, not the move (live-dogfood: refusal ergonomics). For `propose` —
      // the deepest params shape on the wire and the seam agents most often malform — prefix a
      // one-line human steer naming the usual cause before the machine detail: proposal fields left
      // BESIDE the `proposal` wrapper instead of inside it, or a body/hints shape that does not match
      // the graderType's admitted formats. Propose-only on purpose: the other routes' params are flat
      // enough that the Zod paths already read as a steer, and a blanket preamble would bury them.
      const steer =
        req.method === "propose"
          ? "propose takes {proposal: {id, graderType, prompt, body, hints, artifactRef, conceptLinks, activityId}, session} — the usual cause is a proposal field placed beside `proposal` instead of inside it, or a body/hints shape that does not match the graderType; the issues below name the exact paths. "
          : "";
      return refusalResponse(req, req.method, `${steer}malformed params: ${p.error.message}`);
    }

    const session = sessionOf(req);
    // (Memory-out restriction propagation runs post-success, below, through the Trust module —
    // ADR-0027. A read returning an untrusted-origin record restricts the reading session before the
    // result is handed back; numbers carry no provenance, so only text-bearing routes propagate.)
    //
    // A handler may throw two distinct kinds of failure, and they must not be conflated. A
    // ZodError is malformed inner content (e.g. Registrar's ItemSchema.parse on a stored
    // record whose shape the caller supplied) — a content-validation "no", correctly a
    // Refusal carrying a permitted alternative. Anything else (a bun:sqlite write error, a
    // corrupt fsrs/content column, a programming bug) is an internal error, NOT pedagogy: it
    // must be loud, journaled, and never mistaken for the teaching rules saying no (CONTEXT:
    // a Refusal is correct behavior; an internal error is a real failure). Returning it as a
    // Refusal would let the caller "follow a permitted alternative" and silently swallow a
    // lost DB write. The throw of an internal error rolls back the enclosing handle()
    // transaction (the journaled error row is dropped — the failed mutation must not persist).
    let result: Result<unknown>;
    try {
      result = r.handle(
        {
          reg: this.reg,
          canvas: this.canvas,
          conductor: this.conductor,
          sessions: this.sessions,
          library: this.library,
          daemon: {
            prerun: () => this.prerun,
            ingestEvent: (s, event) => this.ingestEvent(s, event),
            setWakePolicy: (s, overrides) => this.setWakePolicy(s, overrides),
            setPendingPosture: (s, posture) => this.pendingPosture.set(s, posture),
            sessionExists: (s) => this.reg.sessionExists(s),
            startAgent: (s, adapter) => this.startAgent(s, adapter),
            reportUsage: (s, report) => this.reportUsage(s, report),
            sessionUsage: (s) => this.sessionUsage(s),
            emitAnswerWake: (s, caller, signal) => this.emitAnswerWake(s, caller, signal),
          },
          approvals: (s) => this.approvalsFor(s),
          admissionDriver: this.opts.admissionDriver,
          pushReviewComponent: (s, name, version, source, trustPath) =>
            this.pushReviewComponent(s, name, version, source, trustPath),
          trust: this.trust,
          extensions: this.extensions,
        },
        p.data,
        session ?? "",
        req,
      );
    } catch (e) {
      if (e instanceof z.ZodError) {
        return refusalResponse(req, req.method, `rejected: ${e.message}`);
      }
      throw e;
    }
    // Stamp the calling Session's last-activity time from the injected clock (ADR-0013): the
    // warm/cold resume decision measures idle against real activity, not just open time. A
    // resumeTrack read is itself activity on the resumed Session, so it touches too; a closed
    // Session is left frozen (touchSession no-ops on it).
    if (session) this.reg.touchSession(session);
    // A session's wake economy is ephemeral (in-memory EventDigest): when the session closes,
    // drop its EventDigest so its per-session wake-policy overrides are cleared (prerequisites §2:
    // overrides cleared at session end) and the lazy state does not leak across a session id reuse.
    if (result.ok && req.method === "closeSession" && session) {
      this.digesters.delete(session);
      this.pendingPosture.delete(session);
      this.usage.delete(session);
      // The session's component approvals are ephemeral, in-memory, session-scoped (ADR-0019): drop
      // them so the next session must review every component again (approve every time).
      this.componentApprovals.delete(session);
      // The session is over: KILL its agent child (ADR-0017). A clean stop is final — the
      // supervisor does not respawn it (the session ended, not a crash).
      this.stopAgent(session);
    }
    if (result.ok) {
      // Memory-out restriction propagation (ADR-0027): the whole invariant — resolve the route's
      // declared provenance, filter to untrusted origins, restrict the subject session — lives in the
      // Trust module's propagate(). One call, so deleting trust.ts breaks propagation in exactly this
      // one place (the deletion test). The subject defaults to the context session; a route may
      // redirect it (a cold resume seeds a fresh Session inside the handler).
      const restrictCtx: RestrictionCtx = { reg: this.reg, conductor: this.conductor };
      this.trust.propagate(req, r.restriction, restrictCtx, result.value, session);
      // Canvas-push (design §1): an authoritative Canvas-mutating route that committed delivers the
      // matching CanvasOp to the session's canvas subscriber. Only route RESULTS push — a renderer
      // `step_advanced` event echo flows through emitEvent (the wake economy), never here, so a gate
      // is never crossed off-protocol by a push. The op is derived from the route result so it
      // carries the live patched artifact / authoritative step the journaled call produced.
      if (session) {
        const op = canvasOpFor(req.method, p.data, result.value);
        if (op) {
          const sink = this.canvasSinks.get(session);
          // Stage the push, never deliver inline: it flushes only after handle()'s transaction
          // commits (F-COMMIT), so a journal-failure rollback delivers no op to the renderer.
          if (sink) this.pendingPushes.push(() => sink(op));
        }
      }
      // A learner's just-made answer wakes the agent (emitAnswerWake — quiz/flashcard/short-answer),
      // so it learns of the response instead of waiting for a typed message or the idle tick. The
      // code-task path (gradeCodeAttempt) emits the same way from its own branch.
      if (req.method === "record" && session) {
        this.emitAnswerWake(session, req.caller, (p.data as { signal: Signal }).signal);
      }
    }
    return result.ok
      ? okResponse(req, result.value)
      : { ...okResponse(req, null), result: { outcome: "refusal", refusal: result.refusal } };
  }

  sessionRestricted(session: string): boolean {
    return this.trust.isRestricted(session);
  }

  // Precompute the sandbox run for a sandbox-brokered method BEFORE the DB transaction opens, so the
  // run (which can block on a runaway and does no DB I/O) never holds a write lock. Returns the
  // RunResult dispatch() will consume, or undefined for a non-sandbox method or a request that can
  // refuse before running (malformed params, a missing/non-code Item). Reads here are read-only.
  private precomputeRun(req: DispatchRequest): RunResult | undefined {
    const session = sessionOf(req);
    if (req.method === "runCode") {
      const rp = RunRequest.safeParse(req.params);
      if (!rp.success) return undefined;
      return this.runCode(rp.data.source, rp.data.language, session);
    }
    if (req.method === "gradeCodeAttempt") {
      const gp = GradeCodeAttemptParams.safeParse(req.params);
      if (!gp.success || session === null) return undefined;
      const item = this.reg.itemState(gp.data.item);
      if (item?.body.format !== "code_task") return undefined;
      const built = buildCodeRun(item.body, gp.data.response, {
        sessionId: session,
        tainted: this.reg.sessionRestricted(session),
      });
      return this.sandbox.run({ ...built, seed: this.seed });
    }
    return undefined;
  }

  // Run guest source in the QuickJS sandbox and stamp the result with the calling session's
  // provenance. The seed is the in-flight context's (seed ?? nowMs), so the run is deterministic
  // and replays byte-identically (ADR-0010). The run never throws — a guest fault, limit hit, or
  // worker crash is a structured RunResult so Dispatch always returns ok with a result the renderer
  // can display (the degradation ladder lands on text).
  private runCode(source: string, language: "js" | "ts", session: string | null): RunResult {
    const provenance: Provenance = {
      sessionId: session ?? "",
      tainted: session ? this.reg.sessionRestricted(session) : false,
    };
    return this.sandbox.run({ source, language, seed: this.seed, provenance });
  }

  // Push the review-to-unlock TRIGGER to the session's live canvas sink (P1-6; ADR-0019/0020). Mirrors
  // the give-up `notice` push: a TRANSIENT delivery straight to the sink (not via canvasOpFor, never
  // stored in this.canvas), so it never journals and never replays into a re-attaching renderer's
  // late-attach snapshot. Fires from the mount route's tainted-fresh-T3 Refusal branch — a refusal commits
  // no journal mutation, so an immediate push is correct (no rollback to stage against, unlike the F-COMMIT
  // route-result push). An absent/closed sink drops it (correct, like every push): a headless caller that
  // hits the refusal simply gets the Refusal with the approveComponent alternative, no pane.
  private pushReviewComponent(
    session: string,
    name: string,
    version: string,
    source: string,
    trustPath: string | null,
  ): void {
    // Carry the restriction source path (when an ingest set one) so the pane can offer "approve &
    // always trust this source" (ADR-0027 slice 4). Omit the field entirely when there is none — a
    // paste/memory_out restriction has no single path to vouch for, so the pane offers only the
    // session-scoped approve.
    this.canvasSinks.get(session)?.({
      type: "review_component",
      name,
      version,
      source,
      ...(trustPath ? { trustPath } : {}),
    });
  }

  // Wake the agent on a learner's just-made answer (the quiz_answered wake economy). Every interactive
  // grading surface routes here so the agent learns of the answer the same way regardless of path: a
  // deterministic attempt (MCQ, code task) carries its own correctness; a self-asserted self-grade
  // (flashcard, short-answer) maps good|easy → correct and again|hard → struggled; a judged attempt
  // defers correctness (it rides grade-on-reconnect), so it emits nothing. Renderer-caller only — the
  // agent's OWN records never wake it. The event coalesces per the wake policy and flushes post-commit.
  private emitAnswerWake(session: string, caller: string, signal: Signal): void {
    if (caller !== "renderer" || signal.kind !== "attempted") return;
    const o = signal.outcome;
    let correct: boolean;
    if (o.adapter === "deterministic") correct = o.correct;
    else if (o.adapter === "self_asserted")
      correct = o.selfGrade === "good" || o.selfGrade === "easy";
    else return; // judged: correctness is deferred to grade-on-reconnect
    this.ingestEvent(session, {
      kind: "quiz_answered",
      atMs: this.now,
      item: signal.item,
      correct,
    });
  }

  // Tear down the sandbox worker (daemon shutdown). Idempotent.
  disposeSandbox(): void {
    this.sandbox.dispose();
  }

  // Spawn (once) the session's agent child (ADR-0017, design §2). Idempotent: a second call for a
  // session that already has a live agent is a no-op, so the CLI can call it on every learn/resume
  // without double-spawning. Refuses (returns spawned:false with a reason) if the daemon was stood
  // up with no socket path — an in-memory Dispatch cannot host an agent that connects back. The
  // supervisor restarts an unexpected crash and is reaped on closeSession / shutdown.
  private startAgent(session: string, adapter: "pi" | "scripted"): { spawned: boolean } {
    if (this.agents.has(session)) return { spawned: false };
    if (!this.opts.socketPath || this.opts.dataDir === undefined) return { spawned: false };
    const spawn = this.opts.spawn ?? spawnAgent;
    const handle = spawn({
      socketPath: this.opts.socketPath,
      dataDir: this.opts.dataDir,
      session,
      adapter,
      // Crash-loop give-up (F-GIVEUP): when the supervisor hits its ceiling it stops respawning, so
      // the registry entry would otherwise wedge the session — a later startAgent would be the
      // idempotent no-op and the session could never restart its agent. Drop the dead entry (only if
      // it is still THIS handle, never a successor a re-spawn registered) so a fresh startAgent
      // respawns. Surfaced loudly to stderr (the supervisor's own default onGiveUp, which this
      // override replaces, no longer fires).
      onGiveUp: (attempts: number) => {
        if (this.agents.get(session) === handle) this.agents.delete(session);
        process.stderr.write(
          `tuitor-agent (session ${session}) crashed ${attempts} times in a row; supervisor gave up — a fresh startAgent will respawn\n`,
        );
        // Surface the give-up to the live FRAME (v0.5 LEGIBLE-AGENT-STATE): without this the renderer
        // sits at "thinking…" forever when the agent crash-loops for a NON-config reason (transient
        // network, an OAuth refresh failing mid-session, a stale daemon env) — the last silent-hang
        // path. A notice is TRANSIENT delivery, not Canvas state: push it STRAIGHT to the live sink
        // (not through canvasOpFor, not stored in this.canvas), so it never journals and never replays
        // into a re-attaching renderer's late-attach snapshot. An absent/closed sink drops it (correct,
        // like every push). The renderer clears the thinking line and shows the error.
        this.canvasSinks.get(session)?.({
          type: "notice",
          level: "error",
          text: "The tutor stopped unexpectedly — run `tuitor doctor` to check your setup.",
        });
      },
    });
    this.agents.set(session, handle);
    return { spawned: true };
  }

  // Spawn (once) the daemon-supervised tuitor-judge child (P1-5; ADR-0017). Idempotent: a second call
  // while a judge is live is a no-op. tuitord calls this at startup ONLY when a judge is configured (a
  // key is present) — a keyless deployment never spawns it and every explain-back defers to the learner
  // (review never waits on a model). Refuses (judgeStarted:false) if the daemon was stood up with no
  // socket path (an in-memory Dispatch cannot host a judge that connects back). The supervisor restarts
  // an unexpected crash and is reaped on shutdown. The spawn factory is injectable so a test stands a
  // token-free stub in (the judge child is never part of byte-stable replay, like the agent/mcp).
  startJudge(adapter: "anthropic" | "scripted" = "anthropic", scriptPath?: string): boolean {
    if (this.judge) return false;
    if (!this.opts.socketPath) return false;
    const supervise = this.opts.superviseJudge ?? superviseJudge;
    const handle: AgentHandle = supervise({
      socketPath: this.opts.socketPath,
      adapter,
      scriptPath,
      // Crash-loop give-up, symmetric with startAgent (F-GIVEUP): without a custom onGiveUp the
      // supervisor's stderr-only default fires and this.judge stays SET, so the early-return at the top
      // wedges every future startJudge — a gave-up judge is dead for the daemon's lifetime and every
      // explain-back silently defers to the learner forever, with no surfaced reason. Drop the dead
      // handle (only if it is still THIS one) so a later startJudge can respawn, set an observable
      // health flag, and log loudly. The judge is daemon-wide (no per-session sink to push a notice to),
      // so the surfacing is the flag + stderr, not a live-frame notice like the agent's.
      onGiveUp: (attempts: number) => {
        if (this.judge === handle) {
          this.judge = undefined;
          this.judgeGaveUp = true;
        }
        process.stderr.write(
          `tuitor-judge crashed ${attempts} times in a row; supervisor gave up — explain-backs will defer to the learner until a judge is respawned\n`,
        );
      },
    });
    this.judge = handle;
    this.judgeGaveUp = false;
    return true;
  }

  // Whether a configured judge crash-looped and the supervisor gave up (F-GIVEUP): observable so a
  // health check / `tuitor doctor` can report the judge as down rather than the loss being silent.
  // Cleared when a fresh judge is (re)spawned.
  judgeDown(): boolean {
    return this.judgeGaveUp;
  }

  // KILL the session's agent child (a clean stop — the supervisor will not respawn it). Idempotent;
  // a session with no agent is a no-op. Fire-and-forget: stop() awaits the child's exit, but the
  // closeSession path must not block the response on it. Public so the socket front reaps the agent
  // when a live renderer's canvas subscription drops (F-AGENTLEAK) — that leaves the Session OPEN
  // (no closeSession), so warm resume re-spawns via the next startAgent.
  stopAgent(session: string): void {
    const handle = this.agents.get(session);
    if (!handle) return;
    this.agents.delete(session);
    void handle.stop();
  }

  // Reap every live agent child AND the judge (daemon shutdown). Awaited so no child outlives the
  // daemon (ADR-0017). The judge is reaped here, not on closeSession, because it is daemon-wide
  // (not session-bound) — it lives for the daemon's lifetime, like the sandbox worker (P1-5).
  async stopAllAgents(): Promise<void> {
    const handles = [...this.agents.values()];
    this.agents.clear();
    const judge = this.judge;
    this.judge = undefined;
    await Promise.all([...handles.map((h) => h.stop()), ...(judge ? [judge.stop()] : [])]);
  }

  // The one handler for the three transient agent side channels (agentTrace = THINKING-TRACES;
  // agentTool / agentText = progress-UX design §4). The agent process forwards the model's throttled
  // reasoning text / a tool-call row / the streaming prose tail; the daemon pushes it STRAIGHT to the
  // session's live canvas sink as the matching transient CanvasOp — mirroring the give-up notice. Like
  // that notice none is Canvas state: never stored in this.canvas (so a late-attach snapshot replays
  // none), never routed through canvasOpFor, and — because handle() returns before the transaction —
  // never journaled and never in the EventDigest. All three are non-deterministic model output rendered
  // as transient chrome only (local-first: rendered, never stored or egressed beyond the LLM call that
  // produced it). Agent-caller only — no other client forwards model output. A session-less request, or
  // one with no canvas subscriber, drops the push (correct, like every push). The daemon adds no clock:
  // the agent owns the throttle (a wall clock in the agent process never touches the journaled move
  // sequence, so replay is unaffected). The channels differ only in their params schema, the noun named
  // in the caller refusal, and the CanvasOp built — all in AGENT_SIDE_CHANNELS.
  private agentSideChannel(
    req: DispatchRequest,
    method: string,
    channel: (typeof AGENT_SIDE_CHANNELS)[string],
  ): DispatchResponse {
    if (req.caller !== "agent") {
      return refusalResponse(
        req,
        method,
        `caller ${req.caller} may not forward ${channel.noun}; this is an agent-only side channel`,
      );
    }
    const tp = channel.params.safeParse(req.params);
    if (!tp.success) return refusalResponse(req, method, `malformed params: ${tp.error.message}`);
    const session = sessionOf(req);
    if (session === null)
      return refusalResponse(req, method, `${channel.subject} must name its session`);
    this.canvasSinks.get(session)?.(channel.op(tp.data as SideChannelParams));
    return okResponse(req, { traced: true });
  }

  // Feed one event into the session's EventDigest and push every produced Digest to the
  // session's sink (if any). The EventDigest is created lazily on first use. The wake economy
  // is deterministic under the injected clock: each event carries its own `atMs`, so a
  // recorded session's Digests recompose byte-identically on replay.
  private ingestEvent(session: string, event: Event): void {
    // Events feed the wake economy ONLY — never authoritative state. A `step_advanced` event is
    // the renderer's echo of a crossing that already happened through the advanceStep route; it
    // must NOT move the Canvas's step here, or a renderer could cross a gate off-protocol by
    // emitting an event instead of calling advanceStep. Pedagogy lives in the protocol (the
    // gate-checked route), so this path coalesces the event and touches no mount state.
    const digester = this.digesterFor(session);
    const digests = digester.ingest(event, this.digestRecords(session));
    const sink = this.sinks.get(session);
    if (sink) {
      // Stage the digest pushes, never deliver inline: they flush only after handle()'s transaction
      // commits (F-COMMIT), so a journal-failure rollback wakes no subscriber for a discarded event.
      for (const d of digests) this.pendingPushes.push(() => sink(d));
    } else {
      this.queueDigests(session, digests);
    }
  }

  // Hold a session's wakes until a subscriber attaches, rather than dropping them: a Digest produced
  // during the spawn-up window or a respawn gap is delivered as soon as the agent (re)subscribes.
  // COALESCES idle wakes: an abandoned-but-open session (agent reaped, no closeSession — warm-resume
  // design) ticks an `idle` Digest every idleThreshold forever, so an unbounded push would, on warm
  // resume, flush hundreds and run one model call PER idle Digest (a token-spend storm). Idle wakes are
  // a single fact ("the learner went quiet"), not a history — keep only the LATEST queued idle and drop
  // earlier ones, so warm resume delivers at most one. Mechanical bursts / learner messages / crashes
  // are real pedagogy state and queue in full.
  private queueDigests(session: string, digests: Digest[]): void {
    if (digests.length === 0) return;
    let queue = this.pending.get(session) ?? [];
    for (const d of digests) {
      if (d.reason === "idle") queue = queue.filter((q) => q.reason !== "idle");
      queue.push(d);
    }
    this.pending.set(session, queue);
  }

  // Drive each open session's EventDigest idle/burst-flush path on the injected wall clock (P1-1):
  // the daemon's own interval calls this with the current time, so an idle session past the threshold
  // wakes the agent and a buffered mechanical burst surfaces without waiting for a later inbound event
  // (the gap the audit names — tick() had no runtime caller). Each session's wakes go to its attached
  // sink, or queue until one attaches (same delivery as an event-driven wake). Not transactional and
  // not journaled: a tick produces transient wakes only (the durable record stays the journaled
  // emitEvent/record calls), so it never enters byte-stable replay. The time is passed in, never read
  // ambiently here — replay-safe under a fake clock (ADR-0010).
  tickSessions(nowMs: number): void {
    // One injected time governs every clock read this tick drives (ADR-0010), exactly as handle()
    // stamps this.now from the request: digestRecords' Registrar reads see the tick's time, not a
    // stale prior request's.
    this.now = nowMs;
    for (const [session, digester] of this.digesters) {
      const digests = digester.tick(nowMs, this.digestRecords(session));
      if (digests.length === 0) continue;
      const sink = this.sinks.get(session);
      if (sink) {
        for (const d of digests) sink(d);
      } else {
        // No subscriber: hold the wakes until one (re)attaches — the spawn-up/respawn-gap window. But
        // an ABANDONED-but-open session (a live renderer Ctrl-C reaps the agent and unsubscribes both
        // sinks WITHOUT closeSession, per warm-resume design) keeps ticking forever, emitting one idle
        // Digest per idleThreshold indefinitely. Queuing them unboundedly would, on warm resume, flush
        // the whole backlog one-by-one and run one model call PER Digest — a token-spend storm
        // proportional to how long the session sat idle. queueDigests COALESCES idle wakes so at most
        // one is ever held (warm resume delivers a single "you were idle" wake, not a storm); the
        // mechanical bursts (real events) still queue in full — they are pedagogy state, not runaway.
        this.queueDigests(session, digests);
      }
    }
  }

  // The session's EventDigest, created lazily on first use. In-memory like the Canvas's mount
  // state — a session's wake economy is ephemeral; the durable record is the Journal/Registrar.
  private digesterFor(session: string): EventDigest {
    let digester = this.digesters.get(session);
    if (!digester) {
      digester = new EventDigest(session);
      // Stamp the opening posture (G1) the verb set before any event existed (learnTrack runs first),
      // so the first composed Digest carries it. Consumed once — a respawned digester is teach default.
      const posture = this.pendingPosture.get(session);
      if (posture) {
        digester.setOpeningPosture(posture);
        this.pendingPosture.delete(session);
      }
      this.digesters.set(session, digester);
    }
    return digester;
  }

  // The Registrar-derived records the EventDigest composes into a Digest (doc 6 §4): mastery
  // deltas (placeholder, v0.1) plus the record-shaped struggle half (v0.2 — wrong-streaks, hint
  // depth, immediate-reveal rate). Read-only and FSRS-untouching (doc 8): this just shapes the
  // Digest the agent reads. Composed with the EventDigest's stream-shaped half into one picture.
  private digestRecords(session: string): DigestRecords {
    return { struggle: this.reg.struggleSnapshot(session) };
  }

  // Per-session wake-policy overrides (v0.2; prerequisites §2). Lives at Dispatch like emitEvent:
  // it tunes the session's EventDigest, daemon-instance state, not learner memory. The overrides
  // layer over the static table; the effective behavior is the table plus these. Journaled
  // automatically (it is a dispatch call). Cleared at session end (clearWakeOverrides). An unknown
  // EventKind in the map fails the SetWakePolicyParams parse upstream — a Refusal, never a silent
  // no-op override.
  private setWakePolicy(session: string, overrides: SetWakePolicyParams["overrides"]): void {
    this.digesterFor(session).setOverrides(overrides);
  }

  // Fold one turn's measured usage into the session cumulative and return the running total (v0.2
  // cost meter). costUsd accumulates only across reports that carried a cost — an all-token-no-cost
  // session (the scripted adapter reports nothing; a future adapter might report tokens only) keeps
  // costUsd undefined rather than a fabricated $0. The accumulator is in-memory; the durable record
  // is the journaled reportUsage calls. Cleared at session close (no leak across a session id reuse).
  private reportUsage(session: string, report: UsageReport): SessionUsage {
    const prev = this.usage.get(session);
    const inputTokens = (prev?.inputTokens ?? 0) + report.inputTokens;
    const outputTokens = (prev?.outputTokens ?? 0) + report.outputTokens;
    const costUsd =
      report.costUsd !== undefined ? (prev?.costUsd ?? 0) + report.costUsd : prev?.costUsd; // no cost in this report: keep the prior cumulative (undefined if never any)
    const next: SessionUsage = {
      version: 1,
      session,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costUsd,
    };
    this.usage.set(session, next);
    // Mirror the running total to the live progress header as a TRANSIENT `usage` CanvasOp (progress-UX
    // design §4). This is chrome only — the journaled reportUsage fold above stays the durable source of
    // truth feeding the footer status bar; this push lets the header tick per-turn instead of lagging an
    // agent re-mount. Pushed STRAIGHT to the canvas sink (never via canvasOpFor, never journaled, never in
    // a late-attach snapshot), exactly like the give-up notice — NO new agent method for usage. Cost is
    // carried only when an adapter priced the turn (undefined cumulative → tokens-only header).
    this.canvasSinks.get(session)?.({
      type: "usage",
      totalTokens: next.totalTokens,
      ...(next.costUsd !== undefined ? { costUsd: next.costUsd } : {}),
    });
    return next;
  }

  // The session's running usage, or a zeroed cumulative if none reported yet. The renderer reads this
  // to render the status-bar meter; a session with no agent (review) simply shows zero.
  sessionUsage(session: string): SessionUsage {
    return (
      this.usage.get(session) ?? {
        version: 1,
        session,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: undefined,
      }
    );
  }

  // A malformed envelope never became a valid Dispatch call, so it is not journaled: the
  // Journal records round-trips whose requests re-parse for verification replay, and a row
  // that fails DispatchRequest.parse on read-back would break that invariant. The refusal
  // still returns to the caller; the failure is the caller's to handle.
  private bareRefusal(raw: unknown, refused: string, reason: string): DispatchResponse {
    const callId =
      raw && typeof raw === "object" && "callId" in raw && typeof raw.callId === "string"
        ? raw.callId
        : "";
    return {
      protocolVersion: PROTOCOL_VERSION,
      callId,
      elapsedMs: 0,
      result: { outcome: "refusal", refusal: { refused, reason, permitted: [] } },
    };
  }
}

// The calling session, from the injected context — the journal partition key and the restriction
// subject. Ambient to the connection, the same for every call in a session, so a read keyed
// only by item id still journals and restricts under its session.
function sessionOf(req: DispatchRequest): string | null {
  return req.context.session ?? null;
}

// `value` is coerced from undefined to null so it survives the journal's JSON round-trip:
// JSON.stringify drops undefined keys, and a missing `value` would fail re-parse on read.
function okResponse(req: DispatchRequest, value: unknown): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "ok", value: value ?? null },
  };
}

function refusalResponse(
  req: DispatchRequest,
  refused: string,
  reason: string,
  permitted: Refusal["permitted"] = [],
): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "refusal", refusal: { refused, reason, permitted } },
  };
}

// An internal error: a real failure on the call path (a SQLite write error, a corrupt stored
// record, a programming bug), distinct from a pedagogical Refusal. It carries no permitted
// alternatives — there is nothing to steer toward, the call simply failed — so a caller can
// never mistake a lost write for the teaching rules saying no.
function errorResponse(req: DispatchRequest, message: string): DispatchResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    callId: req.callId,
    elapsedMs: 0,
    result: { outcome: "error", error: { message } },
  };
}
