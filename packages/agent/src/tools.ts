import {
  ArtifactRef,
  DifficultyEstimate,
  GraderType,
  HintLadder,
  InterleaveDueParams,
  ItemBody,
  Manifest,
  MintMisconceptionParams,
  MountArtifact,
  Placement,
  ProgressSyllabusParams,
  ProposeSyllabusParams,
  RatifySyllabusParams,
  ScaffoldParams,
  ScenePatch,
  SetWakePolicyParams,
  Signal,
  SyllabusStateParams,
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
      "Place THIS lesson's Track under a Subject — the durable domain that groups related Tracks (e.g. Track 'Rust testing' under Subject 'Rust'). On a fresh Track, do this FIRST: pick a Subject from the ones in your profile, or name a new one. The result gives you a stable `handle` (an opaque Track id) — KEEP IT and pass it as `track` to every later curriculum move this session (proposeSyllabus, ratifySyllabus, progressSyllabus, mintMisconception). The result also lists what your sibling Tracks already taught in this Subject (their Concepts + mastery) — plan against it: reuse what the learner already knows, do not re-teach it, and resurface decaying old Concepts to test. This is how you know the learner across topics over time.",
    params: z.object({ subject: z.string() }),
    toMove: (a) => move("placeTrack", { ...a }),
  }),
  tool({
    method: "propose",
    description:
      "Propose a reviewable Item. It stays a proposal until ratified; it never schedules unratified. Its `artifactRef` is what OFFLINE REVIEW re-mounts later with NO model in the loop, so it must be a COMPLETE, self-contained prefab invocation — the SAME full props you would mount right now (a worked-example ref carries its real steps[] plus hints/item/activity/context), NEVER a {version:1} stub. A stub ref re-mounts as an empty, unreviewable widget and is refused.",
    params: z.object({ proposal: ItemProposal }),
    toMove: (a) => move("propose", { ...a }),
  }),
  // mintMisconception (bug H3/H4): the tool the propose-refusal already names. When you author an
  // Item that diagnoses a wrong mental model (suggestedMisconceptions), the tag must already live in
  // the Track's vocabulary — mint it FIRST with this tool, then reference the canonical `tag` it
  // returns. The daemon owns the slug: it canonicalizes your `label` into a stable tag, so a re-mint
  // of the same idea is idempotent (`created:false`) and a typo never forks the vocabulary. `track`
  // is the handle from placeTrack (resolved from your session if you have not placed yet); `session`
  // is filled by the client from the connection.
  tool({
    method: "mintMisconception",
    description:
      "Mint a misconception tag into this Track's vocabulary BEFORE proposing an Item that references it. `label` is the wrong mental model's short name (e.g. 'borrow vs move'); `description` is one plain sentence of the error. Returns the canonical `tag` — reference THAT exact string in the Item's suggestedMisconceptions. `track` is the handle from placeTrack (or omit-the-guess: any value resolves to your session's Track).",
    params: MintMisconceptionParams.omit({ session: true }),
    toMove: (a) => move("mintMisconception", { ...a }),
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
      "Author the planned lesson arc for this Track: an ORDERED list of Concept ids the learner will walk (anchor/worked-example → faded practice → independent retrieval). Plan the arc to TEACH THE TOPIC THOROUGHLY — enough Concepts to do it justice, each taught with real DEPTH across several turns, never compressed into a few shallow steps that rush to a quiz. A meaty topic earns a SUBSTANTIAL, multi-lesson arc; do NOT artificially cap or shorten it — keep teaching until the topic is genuinely covered. Do this FIRST on a cold open, before the first activity — it is the learner's consent point. The Concept ids MUST already exist: upsertConcept each one FIRST, then list those SAME ids here. `track` is the stable handle placeTrack returned (or, before you have placed, any value — the daemon resolves your session's Track); thread the same handle every turn so the plan is ONE durable curriculum, not re-invented prose. A re-propose is a revision (per-Concept upsert: prior consent/progress survive, only the order moves). You still mount exactly ONE step per turn, then KEEP TEACHING lesson by lesson until the arc is done.",
    params: ProposeSyllabusParams.omit({ session: true }),
    toMove: (a) => move("proposeSyllabus", { ...a }),
  }),
  tool({
    method: "ratifySyllabus",
    description:
      "Record the learner's consent to the plan: the Concept ids they approved, in the order they kept. Only ratified entries count as the committed arc. `track` is the stable handle from placeTrack (or any value before you have placed — the daemon resolves your session's Track).",
    params: RatifySyllabusParams,
    toMove: (a) => move("ratifySyllabus", { ...a }),
  }),
  tool({
    method: "progressSyllabus",
    description:
      "Mark one Concept's position in the arc as you move through it (untouched → in_progress → done). Where the learner is in the Track is the first entry that is not done — advance it each turn so you (and the next wake) know exactly where teaching stands. `track` is the stable handle from placeTrack (or any value before you have placed — the daemon resolves your session's Track).",
    params: ProgressSyllabusParams,
    toMove: (a) => move("progressSyllabus", { ...a }),
  }),
  // syllabusState (S2 keep-teaching): the READ that lets you teach a topic-sized curriculum across many
  // turns without re-bootstrapping. Call it at the start of a teaching turn to recover the AUTHORITATIVE
  // plan and your position — the entries (ordered, with their real Concept labels), `current` (the first
  // ratified Concept not yet done = where to teach next), and done/total. KEEP TEACHING while `current`
  // is non-null; when it is null the arc is complete (propose more, or wrap up). Feed `entries` + the
  // statuses straight into an overview-map prefab's `plan` and set `youAreHere` to `current` so the
  // learner sees a moving "you are here". `track` is the stable handle (or any value — it resolves to
  // your session's Track).
  tool({
    method: "syllabusState",
    description:
      "Read your planned arc and your position in it: the ordered Concepts (with labels + status), `current` (the next Concept to teach = first ratified entry not done), and done/total. Call this when you wake into an ongoing topic so you pick up exactly where you left off instead of re-planning. KEEP TEACHING while `current` is set; a null `current` means the curriculum is complete. This is also the data an overview-map prefab's `plan`/`youAreHere` want.",
    params: SyllabusStateParams,
    toMove: (a) => move("syllabusState", { ...a }),
  }),
  // scaffold (S2 fade): the READ that tells you HOW MUCH to scaffold a Concept, as server-side state, so
  // you do not re-guess it each turn. The level is derived from the learner's real FSRS mastery
  // (expertise reversal): full-worked (cold/low mastery — give the full worked example), faded (some
  // mastery — remove some steps, leave gaps the learner fills), bare (high mastery — a bare problem or
  // Socratic prompt, no worked steps). Author the move at the level it returns; cite the mastery number
  // it gives you rather than vibes.
  tool({
    method: "scaffold",
    description:
      "Read the scaffolding level for a Concept — full-worked, faded, or bare — derived from the learner's FSRS mastery (it also returns the mastery number). Use it to decide how much to scaffold the next move: full-worked = give the whole worked example (cold/low mastery), faded = remove some steps and leave gaps to fill, bare = a bare problem or Socratic prompt (high mastery). Let this drive the fade, not your guess.",
    params: ScaffoldParams,
    toMove: (a) => move("scaffold", { ...a }),
  }),
  // interleaveDue (Phase 5a): the READ that drives INTERLEAVING — the EARLIER Concepts in the arc that
  // are due for review right now, so you weave a quick retrieval of earlier material into the current
  // lesson instead of teaching each Concept in an isolated block. Interleaving + spacing is the
  // documented fix for the retrieval-transfer ceiling (blocked practice feels easier but transfers
  // worse). Server-side state, not your guess: the candidates come from the ratified arc's cursor and
  // live FSRS due state, so anything it returns is genuinely earlier AND genuinely due. Omit `track` to
  // read your session's Track.
  tool({
    method: "interleaveDue",
    description:
      "Read the earlier Concepts in your arc that are DUE for review now, so you can interleave a quick retrieval of earlier material into the current lesson (the fix for the retrieval-transfer ceiling — blocked practice transfers worse than interleaved). Returns {concept, position, due} per candidate, most-due first; empty when nothing earlier is due. When it returns a candidate, weave in a brief retrieval of that earlier Concept (a quick quiz/flashcard) before or after the current move, then continue the lesson. Omit `track` to use your session's Track.",
    params: InterleaveDueParams,
    toMove: (a) => move("interleaveDue", { ...a }),
  }),
  tool({
    method: "mount",
    description:
      "Mount an Artifact on the Canvas — what the learner sees. Teach by DRAWING: a `scene` renders a real VISUAL (a chart, diagram, tree, timeline, heatmap, sequence/state/causal diagram, comparison table, annotated code) — this is how you SHOW an idea instead of describing it in prose, and it is a first-class, encouraged move whenever the idea has a shape (the full visual catalog with concrete props is below). A `prefab` is an INTERACTIVE widget the learner acts on. The split is display-vs-act, not good-vs-lesser: a scene SHOWS (the learner reads/studies it); to make the learner ANSWER you add an interactive prefab — a scene that says 'choose an answer' shows no options, so a question needs a prefab. The strongest teaching move is usually BOTH — draw the visual scene, then mount one interactive prefab against it (predict/manipulate/construct). Reach for a scene-visual the moment the learner asks you to 'graph/draw/show/visualize' or whenever what you are teaching has a trend, structure, process, comparison, or cause — never answer those with a prose markdown box. Interactive prefabs and their props: " +
      'worked-example → {kind:"prefab",name:"worked-example",props:{item,activity,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],version:1,prompt:"…",steps:[{content:"the orient/anchor, shown first"},{content:"the next step\'s reasoning",predict:{predictPrompt:"what do you think happens next?"}},…]}} — a guided study-then-predict walkthrough; each step\'s `predict` gates its reveal behind the learner\'s prediction. Author the PIVOTAL step (the "what happens next / which side / what value" moment) AS a `predict` step — never an all-study walk the learner only reads. Mount THIS first on cold/new material (it is the anchor + worked model the science wants before any test), and it satisfies the encode-before-test gate so a quiz on the same Concept is then allowed. ' +
      'quiz → {kind:"prefab",name:"quiz",props:{item,activity,prompt,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],mode:{format:"mcq",options:["…","…"],answerIndex:0}}} (use mode:{format:"short"} for a typed answer); ' +
      'flashcard → {kind:"prefab",name:"flashcard",props:{item,activity,front,back,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}]}}; ' +
      'editor → {kind:"prefab",name:"editor",props:{item,activity,context:"lesson",hints:[{level:1,text:"…"},{level:2,text:"…"},{level:3,text:"…"}],prompt:"…",shape:"fix_this"|"predict_output"|"fill_in_blank",source:"the starter code",language:"js"|"ts",region:{start:0,end:0}}} — a live code pane the learner edits and RUNS; the daemon runs the source in a sandbox and grades it (run/grade fire from the learner\'s keypress, not from you). Its three shapes: `fix_this` makes the whole `source` editable and the learner repairs it (active construction); `predict_output` shows `source` read-only and the learner predicts its output before running (a study-then-predict code shape — it encodes); `fill_in_blank` makes only the `region:{start,end}` character span of `source` editable (a scaffolded fill). The editor Item is a `code_task` body (graderType:"deterministic") whose `executionCheck`/`starter`/`activity`/`region` you set in propose; `shape` here must match the Item\'s `activity`. A code exercise is an ENCODING-then-practice shape: mounting one encodes its Concept, so it satisfies the encode-before-test gate (do NOT mark it coupledPretest — it is not a bare cold quiz, and it is never refused by the gate). ' +
      "Pass `concept` (the Concept id this mount teaches/tests) so the encode-before-test gate is scoped right; set `coupledPretest:true` ONLY when a QUIZ is authored together with its answer-bearing instruction and corrective feedback as one unit (the only cold-question shape allowed without prior encoding). hints MUST be the full 3-level ladder (levels 1,2,3) — reuse the exact id, activity, prompt, options AND hints you gave the Item in propose. A prefab whose props do not match its schema is REFUSED with a reason naming the offending field — fix that field and re-mount (it never silently half-renders). Once the learner has something to attempt, your turn is done: stop. " +
      // The VISUAL CATALOG (S2): teach by DRAWING, not by prose-in-a-box. Pick the visual by the QUESTION you
      // are answering, then mount it as a `scene` (read-only display) whose root is the matching node, or as one
      // of the interactive visual prefabs. A real visual is the path of least resistance — reach for one whenever
      // the right shape is not already a prefab. Every node below is `{kind:"scene",scene:{version:1,root:<node>}}`;
      // the interpreter owns ALL geometry, so you never send x/y/width — only structure + per-element `state`
      // ("highlight"/"dim"/"normal"). The degradation ladder always lands (visual → text outline → markdown), so
      // a rich shape never risks a blank pane.
      'VISUALS — classify the knowledge type by the question the learner needs answered, pick the EXACT terminal form below (not just "a diagram"), and animate (animation-transport/manipulable-param) ONLY when the point IS change-over-time; otherwise a static labeled scene with `state` signaling teaches as well and costs less. No fit anywhere → generate (T3). Pick by the question: ' +
      'trend/series → chart {type:"chart",id:"c",kind:"line",series:[{name:"loss",points:[9,6,4,3,2.4]}],xLabels:["e1","e2","e3","e4","e5"]} (kind:"bar" for magnitude). ' +
      'matrix/density → heatmap {type:"heatmap",id:"h",values:[[0.1,0.8],[0.5,0.2]],rowLabels:["a","b"],colLabels:["x","y"]}. ' +
      'relational/network → diagram {type:"diagram",id:"d",layout:"layered",nodes:[{id:"a",label:"A"},{id:"b",label:"B",state:"highlight"}],edges:[{from:"a",to:"b",label:"calls"}]} (layout:"force" for a free graph). ' +
      'hierarchy/file-tree/AST → tree {type:"tree",id:"t",root:{id:"r",label:"root",children:[{id:"c1",label:"child"}]}}. ' +
      'procedure/algorithm → execution-stepper prefab {kind:"prefab",name:"execution-stepper",props:{version:1,language:"py",source:"def f(n): ...",frames:[{currentLine:1,stack:[{func:"f",vars:[{name:"n",value:"3"}]}],note:"enter",predict:{predictPrompt:"what returns?"}}]}} — the learner pages the trace; a frame\'s `predict` gates its reveal. ' +
      'state machine → state-diagram {type:"state-diagram",id:"s",initial:"idle",states:[{id:"idle",label:"Idle"},{id:"run",label:"Running",state:"highlight"}],transitions:[{from:"idle",to:"run",label:"start"}]}. ' +
      'temporal → timeline {type:"timeline",id:"tl",lanes:[{id:"e",label:"Events"}],events:[{lane:"e",at:1914,label:"WWI"},{lane:"e",at:1939,end:1945,label:"WWII"}]}. ' +
      'causal/feedback → causal-loop {type:"causal-loop",id:"cl",nodes:[{id:"p",label:"Pop"},{id:"r",label:"Resource"}],edges:[{from:"p",to:"r",polarity:"negative"},{from:"r",to:"p",polarity:"positive",loop:"l1"}],loops:[{id:"l1",kind:"balancing"}]}. ' +
      'flow/proportion → flow {type:"flow",id:"f",nodes:[{id:"a",label:"In"},{id:"b",label:"Out"}],links:[{from:"a",to:"b",value:80,label:"80%"}]}. ' +
      'request-trace/interaction → sequence-diagram {type:"sequence-diagram",id:"sq",participants:[{id:"c",label:"Client"},{id:"s",label:"Server"}],messages:[{from:"c",to:"s",label:"GET /x",kind:"sync"},{from:"s",to:"c",label:"200",kind:"return"}]}. ' +
      'side-by-side → comparison-table {type:"comparison-table",id:"ct",subjects:["Stack","Queue"],criteria:["order","use"],cells:[[{text:"LIFO"},{text:"FIFO"}],[{text:"undo"},{text:"jobs"}]]} (cells criteria-major: cells[i][j] = criterion i for subject j). ' +
      'animate any scene → animation-transport prefab {kind:"prefab",name:"animation-transport",props:{version:1,scene:{version:1,root:<node>,steps:[{name:"reveal",patch:[{op:"replace",path:"/root/nodes/1/state",value:"highlight"}]}]},autoplayMs:1200}} — learner-paced play/pause/scrub over the scene\'s steps; a gate step halts autoplay. ' +
      'drag-and-watch → manipulable-param prefab {kind:"prefab",name:"manipulable-param",props:{version:1,scene:{version:1,root:<node>},params:[{id:"k",label:"slope",min:0,max:5,step:1,value:1}],bindings:[{param:"k",at:2,patch:[{op:"replace",path:"/root/series/0/points",value:[0,2,4,6]}]}]}} — the learner drags a slider; the bound patch redraws at each stop. ' +
      'persistent map → overview-map prefab {kind:"prefab",name:"overview-map",props:{version:1,title:"Calculus",nodes:[{id:"lim",label:"Limits"},{id:"der",label:"Derivatives",state:"highlight"}],edges:[{from:"lim",to:"der"}],youAreHere:"der",plan:[{concept:"lim",label:"Limits",status:"done"},{concept:"der",label:"Derivatives",status:"in_progress"}]}} — the curriculum spine; feed it syllabusState\'s entries + current, and patch `youAreHere`/`plan` as you progress so the marker moves without re-mounting. ' +
      "When no catalog shape fits, generate one (searchComponents first, then generateComponent) — T3 is a normal reach, not a last resort. " +
      'generated component → {kind:"generated_component",name:"<authored-name>",version:"<authored-version>",props:{…}} — mount a component you ALREADY authored with generateComponent, by its name@version (the daemon attaches the stored source; do not re-send it). It must be in the library (generated this session or blessed) or the mount is Refused (generate it first). `props` (optional) reaches the component as its frozen host.props, shaped by the propsSchema you authored — the same stored component re-mounts with NEW data, so reuse the library instead of re-generating a variant. ' +
      "ENGAGEMENT LAW: a teaching scene that UNCOVERS an answer must make the learner predict it first. Mark the consequential reveal step `reveal:true` and put a gate step (gate:{item}) BEFORE it — a scene with a reveal but no preceding prediction gate is REFUSED (a watched reveal is the weakest mode). Then drive it with advanceStep; the protocol holds the learner at the gate until they attempt the Item. " +
      'PLACEMENT: mount each interactive teaching activity (quiz/editor/worked-example/flashcard, and a gated walkthrough scene) with placement:"focus" — it becomes the ACTIVE step in the bounded stage and the PRIOR activity folds to a one-line summary (the owner\'s bounded-stage lesson layout). Use placement:"flow" only for chrome meant to scroll and stay (a prose markdown bridge, a run-output card); the persistent overview-map uses placement:"pinned". Keep teaching activities on a CONSISTENT focus placement so the active-bounded / prior-folded layout holds. COMPLY-FIRST: when the learner just asked for a visual ("animate it", "show me", "make it spin"), that visual takes the focus and is the LAST mount of your turn — a worked example or bridge mounted after it folds the visual away, burying exactly what they asked for; teach against it next turn.',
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
      "ALWAYS call this BEFORE generating a component: search the stored components for a reusable widget by description. Results include the blessed library AND your earlier quarantined components (each hit carries its rung); mount any hit directly by name@version instead of authoring new code when one fits. Blessed hits also mount in Restricted sessions; quarantined hits are your own unreviewed drafts.",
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
      'Author a new Generated Component — ONLY after searchComponents found no reusable hit. A component is a TERMINAL widget rendered by opentui, NOT a web/React component: there is NO React, JSX, DOM, document/window, SVG, pixel canvas, or hooks (useState/useEffect) — using any of them crashes it to the Floor (the "could not render an artifact" card). `source` is an ES module exporting `component` (or default) = a factory `(host) => void` where host = { ctx, container, props, emit, onFrame }: build opentui renderables (import { BoxRenderable, TextRenderable, fg } from "@opentui/core") into host.container using host.ctx; read inputs from host.props (frozen, shaped by your propsSchema); send declared events out via host.emit(name, payload); animate by registering host.onFrame((frame) => …). Terminal text is a StyledText: { content: { chunks: [fg("#5fafff")("label")] } }. MINIMAL CORRECT EXAMPLE — `import { BoxRenderable, TextRenderable, fg } from "@opentui/core"; export const component = ({ ctx, container, props }) => { const card = new BoxRenderable(ctx, { id: "card", border: true, width: "100%", flexDirection: "column" }); card.add(new TextRenderable(ctx, { content: { chunks: [fg("#d4d4d4")(String(props.label ?? ""))] } })); container.add(card); };`. EVERY prop read must carry a fallback (props.x ?? default) so a missing optional prop never renders the string "undefined". TO ANIMATE — precompute the frames as STRINGS and SWAP them on the tick (onFrame\'s arg is a frame NUMBER); computing geometry/positions live every tick is the #1 crash source, so prefer pre-built frames + a content swap. ANIMATION EXAMPLE — `const frames = ["frame 0 art", "frame 1 art", "frame 2 art"]; export const component = ({ ctx, container, onFrame }) => { const card = new BoxRenderable(ctx, { border: true, width: "100%", flexDirection: "column" }); const body = new TextRenderable(ctx, { content: { chunks: [fg("#5fafff")(frames[0])] } }); card.add(body); container.add(card); let last = -1; onFrame((frame) => { const i = Math.floor(frame / 8) % frames.length; if (i === last) return; last = i; body.content = { chunks: [fg("#5fafff")(frames[i])] }; }); };`. Stored quarantined (render-only this session; a human reviews the source, then blesses it into the library). The manifest is data — name, version, description (the Floor\'s fallback text), propsSchema, declared events, capabilities. This stores the component and returns {id, name, version, rung} — it does NOT display it. To SHOW it, MOUNT it next: call mount with artifact {kind:"generated_component", name, version} (the exact name and version you authored here) and a placement — the daemon attaches your stored source and the renderer renders it. Do NOT re-send the source on mount; mount by name@version.',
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
  // web_search (G8): GROUND a lesson with current/factual info. PROVIDER-GATED — advertised only when
  // the provider hosts a web search (today: openai-codex); on a provider without it the tool is simply
  // not in the set, so the model never sees it and degrades to its own knowledge (never a hard dep).
  // It lives in TUTORING_TOOLS so the conversion + provider-portability guards cover it, but the
  // tutoringToolsFor(provider) selector filters it out for providers that lack a hosted search. TRUST
  // (load-bearing): using it RESTRICTS the session — the daemon's webSearch route flips the session
  // Restricted via RestrictionCause origin "web" (the same mechanism as ingestion: T2 visuals still
  // mount since they are our trusted code drawing data; a fresh T3 component is review-gated), and the
  // persistent RESTRICTED banner shows. So reach for it SPARINGLY, only when the topic needs
  // current/factual grounding the model lacks — not as a default move.
  tool({
    method: "webSearch",
    description:
      "Search the web to GROUND a lesson when the topic needs current or factual information you lack or should verify (a recent event, a fast-moving fact, a precise figure). Use SPARINGLY — most teaching needs no search; reach for it only when grounding genuinely requires it. IMPORTANT: using this RESTRICTS the session — web content is untrusted, so afterwards any custom (generated) widget pauses for the learner's review before it runs (your charts, diagrams, and other catalog visuals still mount freely — they are trusted code drawing the data). Do not search for something you already know.",
    params: z.object({ query: z.string().min(1), limit: z.number().int().positive().optional() }),
    toMove: (a) => move("webSearch", { ...a }),
  }),
];

// The provider id whose hosted web search the webSearch tool relies on (G8). Web search is gated to
// this provider; on any other the tool is filtered out of the advertised set so the model never sees
// it (degrade silently — never a hard dep). Kept here so the gate is one constant, not a literal
// scattered across the selector and its test.
export const WEB_SEARCH_PROVIDER = "openai-codex";

// Tools advertised + callable for a given provider (G8). The frozen prefix and the pi customTools both
// build from this so they advertise EXACTLY the same set (ADR-0011: the prefix reflects what the model
// can call). Provider-gated tools (web_search) are dropped when the provider lacks the capability, so a
// non-codex session simply never sees web search — no hard dependency, no broken loop. The set is
// fixed for a session (one provider per loop, ADR-0011), so the prefix stays byte-identical across the
// session's turns; it legitimately differs ACROSS providers because the callable set differs.
export function tutoringToolsFor(provider: string): TutoringTool[] {
  if (provider === WEB_SEARCH_PROVIDER) return TUTORING_TOOLS;
  return TUTORING_TOOLS.filter((t) => t.method !== "webSearch");
}

// Validate the model's tool-call arguments against the tool's Zod schema and produce the
// Dispatch move. This is the runtime checkpoint the typebox seam is structure-only about: a
// malformed payload refuses cleanly here (a thrown ZodError the adapter converts), it never
// reaches Dispatch as a half-formed move. The session is NOT added here — the agent client adds
// it from the connection onto every emitted move.
export function callTool(t: TutoringTool, args: unknown): DispatchMove {
  const parsed = t.params.parse(args);
  return t.toMove(parsed);
}
