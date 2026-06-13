import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import type { ItemBody } from "@tuitor/schemas";
import { LocalDispatchClient } from "../src/client";
import { editorPrefab } from "../src/prefabs/editor";
import { mountInteractive, settle } from "./helpers";

// Editor end-to-end through the real seam: the editor Prefab → LocalDispatchClient → daemon's
// Dispatch → sandbox → Registrar. Proves the editor grades NOTHING itself — it submits the
// learner's text and the daemon's execution decides correctness (roadmap 02 exit criterion 2).
// Assertions read the recorded grade_report (unambiguous) plus the inline output pane's presence.

const HINTS = [
  { level: 1, text: "h1" },
  { level: 2, text: "h2" },
  { level: 3, text: "h3" },
];

const dispatchers: Dispatch[] = [];
afterEach(() => {
  for (const d of dispatchers) d.disposeSandbox();
  dispatchers.length = 0;
});

function dbOf(d: Dispatch): Database {
  return (d as unknown as { db: Database }).db;
}
function lastGrade(d: Dispatch): string | undefined {
  return dbOf(d)
    .query<{ fsrs_grade: string }, []>(
      "SELECT fsrs_grade FROM grade_reports ORDER BY rowid DESC LIMIT 1",
    )
    .get()?.fsrs_grade;
}
function gradeCount(d: Dispatch): number {
  return dbOf(d).query<{ n: number }, []>("SELECT COUNT(*) AS n FROM grade_reports").get()?.n ?? 0;
}

function seed(body: ItemBody): { dispatch: Dispatch; clock: () => number } {
  const dispatch = new Dispatch(openDb(":memory:"));
  dispatchers.push(dispatch);
  let now = 5_000_000;
  const clock = () => (now += 1000);
  const drive = (method: string, params: unknown) =>
    dispatch.handle({
      protocolVersion: 1,
      callId: `seed-${now}`,
      caller: "agent",
      method,
      params,
      context: { nowMs: clock(), session: "ew" },
    });
  drive("openTrack", { id: "ewt", topic: "JS", session: "ew" });
  drive("openSession", { id: "ew", track: "ewt" });
  drive("upsertConcept", { id: "ewc", label: "C", track: "ewt", prereqs: [], session: "ew" });
  drive("openActivity", { id: "ewa", session: "ew", kind: "code" });
  drive("propose", {
    proposal: {
      id: "ewi",
      graderType: "deterministic",
      prompt: "Predict:",
      body,
      hints: HINTS,
      artifactRef: { artifact: "prefab", name: "editor", props: {} },
      conceptLinks: ["ewc"],
      activityId: "ewa",
    },
    session: "ew",
  });
  drive("ratify", { item: "ewi", verdict: "kept" });
  drive("schedule", { item: "ewi" });
  return { dispatch, clock };
}

const PREDICT_BODY: ItemBody = {
  format: "code_task",
  starter: "console.log(6 * 7);",
  executionCheck: "true",
  activity: "predict_output",
};

function props(
  shape: "predict_output" | "fix_this" | "fill_in_blank",
  source: string,
  region?: { start: number; end: number },
) {
  return {
    item: "ewi",
    activity: "ewa",
    prompt: "Predict:",
    context: "lesson" as const,
    hints: HINTS,
    shape,
    source,
    language: "js" as const,
    region,
  };
}

test("a correct prediction grades Good by real execution (no model)", async () => {
  const { dispatch, clock } = seed(PREDICT_BODY);
  const client = new LocalDispatchClient(dispatch, "ew", clock);
  const { mockInput, dispose } = await mountInteractive(
    editorPrefab,
    props("predict_output", "console.log(6 * 7);"),
    client,
  );
  mockInput.typeText("42");
  await settle();
  mockInput.pressKey("s", { ctrl: true });
  await settle();
  dispose();
  expect(lastGrade(dispatch)).toBe("good");
});

test("a wrong prediction grades Again", async () => {
  const { dispatch, clock } = seed(PREDICT_BODY);
  const client = new LocalDispatchClient(dispatch, "ew", clock);
  const { mockInput, dispose } = await mountInteractive(
    editorPrefab,
    props("predict_output", "console.log(6 * 7);"),
    client,
  );
  mockInput.typeText("99");
  await settle();
  mockInput.pressKey("s", { ctrl: true });
  await settle();
  dispose();
  expect(lastGrade(dispatch)).toBe("again");
});

test("fix_this: the edited source is graded against the execution check", async () => {
  const body: ItemBody = {
    format: "code_task",
    starter: "function f(){ return 1; }",
    executionCheck: "f() === 2",
    activity: "fix_this",
  };
  const { dispatch, clock } = seed(body);
  const client = new LocalDispatchClient(dispatch, "ew", clock);
  const mounted = await mountInteractive(
    editorPrefab,
    props("fix_this", "function f(){ return 1; }"),
    client,
  );
  // Replace the textarea contents with the fix (setText is a clean slate — avoids cursor/selection
  // ambiguity that retyping over the seeded starter would introduce).
  const root = mounted.renderer.root.getRenderable("editor-ewi") as unknown as {
    editor: { setText: (s: string) => void };
  };
  root.editor.setText("function f(){ return 2; }");
  await mounted.renderOnce();
  mounted.mockInput.pressKey("s", { ctrl: true });
  await settle();
  mounted.dispose();
  expect(lastGrade(dispatch)).toBe("good");
});

test("ctrl-r runs the assembled source without grading (no attempt recorded)", async () => {
  const { dispatch, clock } = seed(PREDICT_BODY);
  const client = new LocalDispatchClient(dispatch, "ew", clock);
  const { mockInput, renderOnce, captureCharFrame, dispose } = await mountInteractive(
    editorPrefab,
    props("predict_output", "console.log('scratch');"),
    client,
  );
  mockInput.pressKey("r", { ctrl: true });
  await settle();
  await renderOnce();
  const frame = captureCharFrame();
  dispose();
  expect(frame).toContain("scratch");
  expect(gradeCount(dispatch)).toBe(0);
});

test("fill_in_blank: only the hole is editable; submit assembles prefix+hole+suffix", async () => {
  const { dispatch, clock } = seed(PREDICT_BODY);
  const client = new LocalDispatchClient(dispatch, "ew", clock);
  const mounted = await mountInteractive(
    editorPrefab,
    props("fill_in_blank", "console.log(2 + 3);", { start: 14, end: 15 }),
    client,
  );
  const root = mounted.renderer.root.getRenderable("editor-ewi") as unknown as {
    editor: { setText: (s: string) => void };
  };
  // The textarea holds only the hole "+"; replace with "*" so the assembled source runs 2 * 3.
  root.editor.setText("*");
  await mounted.renderOnce();
  mounted.mockInput.pressKey("r", { ctrl: true });
  await settle();
  await mounted.renderOnce();
  const frame = mounted.captureCharFrame();
  mounted.dispose();
  expect(frame).toContain("6");
});
