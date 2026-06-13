import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Dispatch, openDb } from "@tuitor/daemon";
import { type DispatchRequest, PROTOCOL_VERSION } from "@tuitor/schemas";

// Regenerate the renderer's playback fixture: a small recorded lesson session, driven
// through a real daemon Dispatch over an in-memory DB, with the journal written as readable
// JSON. The playback driver replays this with zero daemon and zero tokens (roadmap 01,
// step 5). It must replay byte-stably, so the clock is injected and advances deterministically
// — never an ambient read. Regenerate with `bun run scripts/gen-playback-fixture.ts` from
// packages/renderer; the script runs biome itself so the output is byte-identical every time
// (same convention as the daemon and agent fixtures). CI diffs the checked-in fixture; never
// hand-edit it.

const SESSION = "play-sess";
const OUT = join(import.meta.dir, "..", "test", "fixtures", `${SESSION}.json`);

const HINTS = [
  { level: 1, text: "It hands the value to the function." },
  { level: 2, text: "Think about who owns it afterwards." },
  { level: 3, text: "The original binding can no longer be used." },
];

const d = new Dispatch(openDb(":memory:"));
let t = 2_000_000;
let n = 0;
const call = (method: string, params: unknown) => {
  t += 1500;
  const req: DispatchRequest = {
    protocolVersion: PROTOCOL_VERSION,
    callId: `${SESSION}-${n++}`,
    caller: "agent",
    method,
    params,
    context: { nowMs: t, session: SESSION },
  };
  d.handle(req);
};

call("openTrack", { id: "play-trk", topic: "Rust ownership", session: SESSION });
call("openSession", { id: SESSION, track: "play-trk" });
call("upsertConcept", {
  id: "play-c1",
  label: "Move semantics",
  track: "play-trk",
  prereqs: [],
  session: SESSION,
});
call("openActivity", { id: "play-a1", session: SESSION, kind: "quiz" });
call("propose", {
  proposal: {
    id: "play-i1",
    graderType: "deterministic",
    prompt: "What happens to a String when you pass it to a function by value?",
    body: {
      format: "mcq",
      options: ["It is copied", "It is moved", "It is borrowed"],
      answerIndex: 1,
    },
    hints: HINTS,
    artifactRef: { artifact: "prefab", name: "quiz", props: {} },
    conceptLinks: ["play-c1"],
    activityId: "play-a1",
  },
  session: SESSION,
});
call("record", {
  signal: {
    kind: "attempted",
    item: "play-i1",
    activity: "play-a1",
    response: "It is moved",
    outcome: { adapter: "deterministic", correct: true },
    hintsUsed: 0,
    context: "lesson",
  },
  session: SESSION,
});
call("ratify", { item: "play-i1", verdict: "kept" });
call("schedule", { item: "play-i1" });
call("mastery", { concept: "play-c1" });
call("closeSession", { session: SESSION });

const entries = d.journal.read(SESSION);
writeFileSync(OUT, `${JSON.stringify(entries, null, 2)}\n`);

// Hand whitespace to biome so the fixture is byte-identical on every regenerate (the agent
// fixtures' convention): CI diffs the checked-in file, so it must be deterministic without a
// manual reformat step.
await Bun.spawn(["bunx", "biome", "check", "--write", OUT], {
  stdout: "ignore",
  stderr: "ignore",
}).exited;

console.log(`wrote ${entries.length} entries to ${OUT}`);
