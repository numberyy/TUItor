import {
  ArtifactRef,
  DifficultyEstimate,
  GraderType,
  HintLadder,
  ItemBody,
  Manifest,
  MountArtifact,
  Placement,
  ProgressSyllabusParams,
  ProposeSyllabusParams,
  RatifySyllabusParams,
  ScenePatch,
  SetWakePolicyParams,
  Signal,
} from "@tuitor/schemas";
import { z } from "zod";
import type { DispatchMove } from "./port";

// The tutoring tools (CONTEXT: AgentPort; doc 6 §6 "tools (thin shims over Dispatch)"). The
// closed set of moves the tutor can make, each a thin shim over one Dispatch method. They are
// defined in *our* vocabulary as Zod schemas; the pi adapter advertises them to the model by
// converting each schema to typebox at the seam (typebox.ts) — pi's coding tools are never
// registered (createAgentSession runs with noTools:"all"), so the model sees only these.
//
// A tool's job is purely to *name a Dispatch move*: validate the model's arguments against the
// Zod schema (the checkpoint — a payload pi's typebox might wave through is still rejected here
// before any move is emitted) and return the DispatchMove the agent client will send over the
// socket as the `agent` caller. Pedagogy lives in the Registrar's preconditions, not here: a
// tool never decides whether a reveal is allowed — it asks, and the Registrar answers with a
// Refusal carrying permitted alternatives (CONTEXT: Refusal). `mayReveal`/`nextHintLevel` are
// the gate *queries*; the escalation state is server-side.

// One tutoring tool: a Dispatch method name, an LLM-facing description, the Zod schema its
// arguments must satisfy, and the mapping from validated args to the Dispatch move's params.
// A tool never names the session; the agent client fills it in from the connection for the
// moves whose params carry a `session` key (mirroring the renderer split), exactly as a move
// never names wire framing.
export type TutoringTool = {
  method: string;
  description: string;
  params: z.ZodTypeAny;
  toMove: (args: unknown) => DispatchMove;
};

// Define a tool with its parameter type inferred locally, then erase the generic so the array can
// hold tools of different param shapes. The erasure is sound: callTool always parses through
// `params` before invoking `toMove`, so `toMove` only ever sees a validated value of its own type.
function tool<P>(t: {
  method: string;
  description: string;
  params: z.ZodType<P>;
  toMove: (args: P) => DispatchMove;
}): TutoringTool {
  return t as TutoringTool;
}

// A Dispatch move over a method + params, in the shape port.ts defines. The session is added by
// the agent client from the connection (client.ts), never by the tool.
function move(method: string, params: Record<string, unknown>): DispatchMove {
  return { kind: "dispatch", call: { method, params } };
}

// The ItemProposal the propose route validates (mirrors daemon dispatch.ts's ItemProposalSchema,
// kept in our schemas' vocabulary so the model fills the same shape the Registrar stores under).
const ItemProposal = z.object({
  id: z.string(),
  graderType: GraderType,
  prompt: z.string(),
  body: ItemBody,
  hints: HintLadder,
  artifactRef: ArtifactRef,
  conceptLinks: z.array(z.string()),
  activityId: z.string(),
  // Struggle-seeded curriculum metadata (v0.2; doc 8). Optional. Misconception refs validate
  // against the Track vocabulary at the Dispatch propose seam (refused with the mint alternative).
  difficultyEstimate: DifficultyEstimate.optional(),
  suggestedMisconceptions: z.array(z.string()).optional(),
});

// The closed tutoring-tool set. Each entry's Zod params match its Dispatch route exactly, minus
// the connection-supplied `session` (the agent client fills it in). These are precisely the moves
// the scripted fixture arc exercises (open/close Activity, propose, mount, mayReveal,
// nextHintLevel, ratify, schedule, record, upsertConcept) — the pi adapter advertises the same
// set the deterministic adapter drives, so both AgentPort implementations speak one vocabulary.
export const TUTORING_TOOLS: TutoringTool[] = [
  tool({
    method: "openActivity",
    description:
      "Open ONE teaching activity (a short id + a kind like 'lesson' or 'quiz') for the move you are about to make, then mount into it. Open at most one per turn — you never need an activity merely to think, and you must not pre-open a series of them. Its proposed Items surface for ratify at its close. The episode is the session's own — you do not name it.",
    params: z.object({ id: z.string(), kind: z.string() }),
    toMove: (a) => move("openActivity", { ...a }),
  }),
  tool({
    method: "closeActivity",
    description: "Close an activity; surfaces its proposed Items as a keep/edit/drop ratify card.",
    params: z.object({ id: z.string() }),
    toMove: (a) => move("closeActivity", { ...a }),
  }),
  tool({
    method: "upsertConcept",
    description:
      "Create or update a Concept node and its prerequisite edges (DAG-enforced). The Concept attaches to the current lesson's Track automatically; prereqs name other Concept ids.",
    params: z.object({
      id: z.string(),
      label: z.string(),
      prereqs: z.array(z.string()),
    }),
    toMove: (a) => move("upsertConcept", { ...a }),
  }),
  tool({
    method: "placeTrack",
    description:
      "Place THIS lesson's Track under a Subject — the durable domain that groups related Tracks (e.g. Track 'Rust testing' under Subject 'Rust'). On a fresh Track, do this FIRST: pick a Subject from the ones in your profile, or name a new one. The result lists what your sibling Tracks already taught in this Subject (their Concepts + mastery) — plan against it: reuse what the learner already knows, do not re-teach it, and resurface decaying old Concepts to test. This is how you know the learner across topics over time.",
    params: z.object({ subject: z.string() }),
    toMove: (a) => move("placeTrack", { ...a }),
  }),
  tool({
    method: "propose",
    description:
      "Propose a reviewable Item. It stays a proposal until ratified; it never schedules unratified.",
    params: z.object({ proposal: ItemProposal }),
    toMove: (a) => move("propose", { ...a }),
  }),
  // --- Syllabus tools (audit P0-3; pre-v1 audit §2b/§5; plans/11 §1). The lesson-ARC layer: the agent
  // commits to a planned sequence of Concepts (worked example → faded completion → independent retrieval)
  // and executes exactly ONE step per turn. This is orthogonal to the one-mounted-thing-per-turn cadence
  // — holding a plan ACROSS turns is correct; mounting several widgets in one turn is the mistake. On a
  // cold open, author the Syllabus FIRST (the learner's consent point) before the first activity, then
  // mark progress as you walk it. `session` is filled by the agent client from the connection (the
  // proposeSyllabus route's params carry it for taint provenance); the tool never names it, exactly as
  // no tool names the session.
  tool({
    method: "proposeSyllabus",
    description:
      "Author the planned lesson arc for this Track: an ORDERED list of Concept ids the learner will walk (anchor/worked-example → faded practice → independent retrieval). Do this FIRST on a cold open, before the first activity — it is the learner's consent point. The Concept ids MUST already exist: upsertConcept each one FIRST, then list those SAME ids here. `track` is resolved from your session — you do not know its slug and never need to; pass the topic as `track` (any value is accepted; the daemon uses your session's Track). A re-propose is a revision (per-Concept upsert: prior consent/progress survive, only the order moves). You still mount exactly ONE step per turn.",
    params: ProposeSyllabusParams.omit({ session: true }),
    toMove: (a) => move("proposeSyllabus", { ...a }),
  }),
  tool({
    method: "ratifySyllabus",
    description:
      "Record the learner's consent to the plan: the Concept ids they approved, in the order they kept. Only ratified entries count as the committed arc. `track` is resolved from your session (pass the topic; the daemon uses your session's Track).",
    params: RatifySyllabusParams,
    toMove: (a) => move("ratifySyllabus", { ...a }),
  }),
  tool({
    method: "progressSyllabus",
    description:
      "Mark one Concept's position in the arc as you move through it (untouched → in_progress → done). Where the learner is in the Track is the first entry that is not done. `track` is resolved from your session (pass the topic; the daemon uses your session's Track).",
    params: ProgressSyllabusParams,
    toMove: (a) => move("progressSyllabus", { ...a }),
  }),
  tool({
    method: "mount",
    description:
      "Mount an Artifact on the Canvas — what the learner sees. Two kinds matter. A `scene` is a PASSIVE display (boxes, styled text, annotated code, tables — read-only; nothing to answer). A `prefab` is an INTERACTIVE widget the learner acts on. To make the learner ANSWER, you MUST mount a prefab — a scene that says 'choose an answer' shows no options, so nothing is selectable. Interactive prefabs and their props: " +
      'worked-example → {kind:"prefab",name:"worked-example",props:{item,activity,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],version:1,prompt:"…",steps:[{content:"the orient/anchor, shown first"},{content:"the next step\'s reasoning",predict:{predictPrompt:"what do you think happens next?"}},…]}} — a guided study-then-predict walkthrough; each step\'s `predict` gates its reveal behind the learner\'s prediction. Mount THIS first on cold/new material (it is the anchor + worked model the science wants before any test), and it satisfies the encode-before-test gate so a quiz on the same Concept is then allowed. ' +
      'quiz → {kind:"prefab",name:"quiz",props:{item,activity,prompt,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],mode:{format:"mcq",options:["…","…"],answerIndex:0}}} (use mode:{format:"short"} for a typed answer); ' +
      'flashcard → {kind:"prefab",name:"flashcard",props:{item,activity,front,back,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}]}}; ' +
      'editor → {kind:"prefab",name:"editor",props:{item,activity,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],prompt:"…",shape:"fix_this"|"predict_output"|"fill_in_blank",source:"the starter code",language:"js"|"ts",region:{start:0,end:0}}} — a live code pane the learner edits and RUNS; the daemon runs the source in a sandbox and grades it (run/grade fire from the learner\'s keypress, not from you). Its three shapes: `fix_this` makes the whole `source` editable and the learner repairs it (active construction); `predict_output` shows `source` read-only and the learner predicts its output before running (a study-then-predict code shape — it encodes); `fill_in_blank` makes only the `region:{start,end}` character span of `source` editable (a scaffolded fill). The editor Item is a `code_task` body (graderType:"deterministic") whose `executionCheck`/`starter`/`activity`/`region` you set in propose; `shape` here must match the Item\'s `activity`. A code exercise is an ENCODING-then-practice shape: mounting one encodes its Concept, so it satisfies the encode-before-test gate (do NOT mark it coupledPretest — it is not a bare cold quiz, and it is never refused by the gate). ' +
      "Pass `concept` (the Concept id this mount teaches/tests) so the encode-before-test gate is scoped right; set `coupledPretest:true` ONLY when a QUIZ is authored together with its answer-bearing instruction and corrective feedback as one unit (the only cold-question shape allowed without prior encoding). hints MUST be the full 3-level ladder (levels 1,2,3) — reuse the exact id, activity, prompt, options AND hints you gave the Item in propose. Once the learner has something to attempt, your turn is done: stop.",
    params: z.object({
      handle: z.string(),
      artifact: MountArtifact,
      placement: Placement,
      concept: z.string().optional(),
      coupledPretest: z.boolean().optional(),
    }),
    toMove: (a) => move("mount", { ...a }),
  }),
  // --- Scene walkthrough tools (audit P1-7; pre-v1 audit §3 "Scene gate steps + patch"). A mounted
  // Scene can carry gate `steps` (predict-then-reveal): each step is a cumulative JSON-Patch from the
  // prior step, optionally gated on an Item the learner must ATTEMPT before the step reveals. These two
  // tools drive that walkthrough — `patch` edits the live Scene tree, `advanceStep` moves the step
  // cursor (the daemon enforces the gate, refusing a forward move past an un-attempted gate Item). The
  // daemon owns step position; `handle` names the mounted Scene; `session` is filled by the client.
  tool({
    method: "patch",
    description:
      "Edit a mounted Scene in place with a JSON-Patch (RFC 6902): reveal an annotation, swap a value, add a node — never re-mount the whole Scene. `handle` names the mounted Scene; `patch` is the ordered op list. A path that does not resolve is Refused (steering), not a silent no-op.",
    params: z.object({ handle: z.string(), patch: ScenePatch }),
    toMove: (a) => move("patch", { ...a }),
  }),
  tool({
    method: "advanceStep",
    description:
      "Move a mounted Scene walkthrough's step cursor to step `to` (0-based; -1 = back to the base, before step 0). This is the predict-then-reveal mechanism: a step with a `gate.item` will NOT reveal forward until the learner has ATTEMPTED that Item — a forward move across an un-attempted gate is Refused naming the Item (mount its prefab and let them try first). Backward is always allowed. `handle` names the mounted Scene.",
    params: z.object({ handle: z.string(), to: z.number().int().min(-1) }),
    toMove: (a) => move("advanceStep", { ...a }),
  }),
  // --- T3 component tools (v0.3 prereqs §3/§6). The reuse-before-generate ladder, expressed as tool
  // ORDERING + descriptions (ADR-0005 posture): search_components comes FIRST so the model reaches for
  // a blessed library hit before authoring new code. The schemas are PROVIDER-PORTABLE (no Zod tuples —
  // the OpenAI-compat guard in typebox.test.ts iterates every tool). There is deliberately NO bless or
  // promote tool: climbing the trust ladder is always a human act (ADR-0014), driven only by the CLI.
  tool({
    method: "searchComponents",
    description:
      "ALWAYS call this BEFORE generating a component: search the blessed library for a reusable widget by description. Reuse a hit instead of authoring new code when one fits.",
    params: z.object({ query: z.string(), limit: z.number().int().positive().optional() }),
    toMove: (a) => move("searchComponents", { ...a }),
  }),
  tool({
    method: "getComponent",
    description:
      "Fetch a blessed library component's manifest + thumbnail by id (name@version) to decide whether to reuse it. Returns no source — reuse it by mounting its id.",
    params: z.object({ id: z.string() }),
    toMove: (a) => move("getComponent", { ...a }),
  }),
  tool({
    method: "generateComponent",
    description:
      "Author a new Generated Component (only after searchComponents found no reusable hit). Provide the module source and its manifest; it is stored quarantined (render-only this session; a human blesses it into the library). The manifest is data — name, version, description (the Floor's text), propsSchema, declared events, capabilities.",
    params: z.object({ source: z.string(), manifest: Manifest }),
    toMove: (a) => move("generateComponent", { ...a }),
  }),
  // There is deliberately NO approveComponent tool here (C1): approving a quarantined component for a
  // tainted session is the renderer's review-to-unlock — a HUMAN act, after the user reads the source
  // (ADR-0019/0020). Giving the agent that move would let it self-approve its own fresh component in a
  // tainted session, defeating the trust ladder; Dispatch additionally restricts approveComponent to
  // the renderer caller, so even a hand-crafted agent envelope is Refused.
  tool({
    method: "mayReveal",
    description:
      "Ask whether the answer may be revealed. Refused with permitted alternatives if no attempt landed yet.",
    params: z.object({ item: z.string() }),
    toMove: (a) => move("mayReveal", { ...a }),
  }),
  tool({
    method: "nextHintLevel",
    description: "Ask for the next permitted hint level (server-side escalation state).",
    params: z.object({ item: z.string() }),
    toMove: (a) => move("nextHintLevel", { ...a }),
  }),
  tool({
    method: "ratify",
    description: "Ratify a proposed Item (keep/edit/dropped). Only ratified Items may schedule.",
    params: z.object({ item: z.string(), verdict: z.enum(["kept", "edited", "dropped"]) }),
    toMove: (a) => move("ratify", { ...a }),
  }),
  tool({
    method: "schedule",
    description: "Schedule a ratified Item into the review queue.",
    params: z.object({ item: z.string() }),
    toMove: (a) => move("schedule", { ...a }),
  }),
  tool({
    method: "record",
    description: "Record a pedagogical Signal (attempt, hint taken, reveal, ratify, grade).",
    params: z.object({ signal: Signal }),
    toMove: (a) => move("record", { ...a }),
  }),
  // set_wake_policy (v0.2; prerequisites §2): the "hover vs withdraw" lever the struggle work
  // tunes. Per-session overrides over the static wake table, keyed by the closed EventKind
  // vocabulary; suppress drops a wake while still recording the event. Session-scoped, cleared at
  // session end. Adding a tool between phases is fine — the tool list is frozen PER SESSION.
  tool({
    method: "setWakePolicy",
    description:
      "Tune this session's wake policy: per-event overrides (immediate/coalesce/suppress) over the static table. The hover-vs-withdraw lever.",
    params: SetWakePolicyParams,
    toMove: (a) => move("setWakePolicy", { ...a }),
  }),
];

// Validate the model's tool-call arguments against the tool's Zod schema and produce the
// Dispatch move. This is the runtime checkpoint the typebox seam is structure-only about: a
// malformed payload refuses cleanly here (a thrown ZodError the adapter converts), it never
// reaches Dispatch as a half-formed move. The session is NOT added here — the agent client adds
// it from the connection onto every emitted move.
export function callTool(t: TutoringTool, args: unknown): DispatchMove {
  const parsed = t.params.parse(args);
  return t.toMove(parsed);
}
