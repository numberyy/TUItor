import { describe, expect, test } from "bun:test";
import { Dispatch, openDb } from "@tuitor/daemon";
import {
  type DispatchRequest,
  ExportItems,
  FsrsGrade,
  type Item,
  type ItemBody,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { buildAnkiRows, toAnkiTsv } from "../src/export";

// The Anki export bridge (v0.4 ecosystem bridge). buildAnkiRows is PURE — it derives the Anki Basic-note
// rows (front/back/tags) from the exported Items + Concept-id -> label map — so the front/back/skip logic
// is unit-tested here, away from the socket. The daemon-side scheduled-only read is tested in the daemon
// suite (export.test.ts); the route returns exactly { items, labels }, the shape this builder consumes.

// GRADE-SUBSET INVARIANT (documented, asserted): FsrsGrade is already 1:1 with Anki's four buttons, so a
// review-history export would need NO remap. A Basic-note TSV import carries no grade state anyway, so the
// export ships content only — but the match is what makes a future history export a no-op, so pin it here.
test("FsrsGrade is exactly Anki's four buttons in order — no remap on export", () => {
  expect(FsrsGrade.options).toEqual(["again", "hard", "good", "easy"]);
});

function item(id: string, prompt: string, body: ItemBody, conceptLinks = ["c1"]): Item {
  return {
    version: 1,
    id,
    graderType:
      body.format === "flashcard"
        ? "self_asserted"
        : body.format === "explain_back"
          ? "judged"
          : "deterministic",
    status: "scheduled",
    prompt,
    body,
    hints: [
      { level: 1, text: "h1" },
      { level: 2, text: "h2" },
      { level: 3, text: "h3" },
    ],
    artifactRef: { artifact: "prefab", name: "quiz", props: {} },
    conceptLinks,
    episodeAnchor: "ep",
    provenance: { sessionId: "sess", tainted: false },
  };
}

describe("buildAnkiRows — back derivation per body format", () => {
  const labels = { c1: "Borrowing", c2: "lifetime elision" };

  test("flashcard back is body.back; tags are the linked Concept labels (spaces -> underscores)", () => {
    const { rows, skipped } = buildAnkiRows(
      [
        item("f1", "What is a move?", { format: "flashcard", back: "ownership transfers" }, [
          "c1",
          "c2",
        ]),
      ],
      labels,
    );
    expect(skipped).toBe(0);
    expect(rows[0]).toEqual({
      front: "What is a move?",
      back: "ownership transfers",
      tags: ["Borrowing", "lifetime_elision"],
    });
  });

  test("mcq back is options[answerIndex]", () => {
    const { rows } = buildAnkiRows(
      [item("m1", "Pick one", { format: "mcq", options: ["x", "y", "z"], answerIndex: 1 })],
      labels,
    );
    expect(rows[0]?.back).toBe("y");
  });

  test("cloze back fills the gaps in body.text with the blanks", () => {
    const { rows } = buildAnkiRows(
      [
        item("z1", "Fill it", {
          format: "cloze",
          text: "A {{c1::value}} is moved, not {{c2::copied}}.",
          blanks: ["value", "copied"],
        }),
      ],
      labels,
    );
    expect(rows[0]?.back).toBe("A value is moved, not copied.");
  });

  test("cloze with no recognizable gap falls back to the joined blanks", () => {
    const { rows } = buildAnkiRows(
      [item("z2", "Term?", { format: "cloze", text: "the answer", blanks: ["foo", "bar"] })],
      labels,
    );
    expect(rows[0]?.back).toBe("foo, bar");
  });
});

describe("buildAnkiRows — code_task and explain_back are skipped and counted", () => {
  test("code_task is skipped (no clean textual answer) and counted", () => {
    const { rows, skipped } = buildAnkiRows(
      [item("ct1", "Fix this", { format: "code_task", executionCheck: "out === 1" })],
      {},
    );
    expect(rows).toEqual([]);
    expect(skipped).toBe(1);
  });

  test("explain_back is skipped and counted; clean Items still export alongside", () => {
    const { rows, skipped } = buildAnkiRows(
      [
        item("e1", "Explain ownership", { format: "explain_back", rubric: "say it back" }),
        item("f1", "front", { format: "flashcard", back: "back" }),
      ],
      { c1: "Borrowing" },
    );
    expect(rows.map((r) => r.front)).toEqual(["front"]);
    expect(skipped).toBe(1);
  });
});

describe("buildAnkiRows — TSV stays well-formed and empty input is safe", () => {
  test("tabs and newlines in field text are escaped so the TSV stays one row per note", () => {
    const { rows } = buildAnkiRows(
      [item("f1", "line1\nline2\twith tab", { format: "flashcard", back: "a\tb\nc" })],
      { c1: "Borrowing" },
    );
    const front = rows[0]?.front ?? "";
    const back = rows[0]?.back ?? "";
    expect(front).not.toContain("\t");
    expect(front).not.toContain("\n");
    expect(front).toBe("line1<br>line2 with tab");
    expect(back).toBe("a b<br>c");
    // The serialized line has exactly two tab separators (front \t back \t tags) -> 3 fields.
    expect(toAnkiTsv(rows).split("\n")[0]?.split("\t").length).toBe(3);
  });

  test("an unresolved Concept id is dropped from tags, never emitted as a raw id", () => {
    const { rows } = buildAnkiRows(
      [item("f1", "front", { format: "flashcard", back: "back" }, ["c1", "ghost"])],
      { c1: "Borrowing" },
    );
    expect(rows[0]?.tags).toEqual(["Borrowing"]);
  });

  test("empty input yields no rows, zero skipped, and an empty serialized body", () => {
    const { rows, skipped } = buildAnkiRows([], {});
    expect(rows).toEqual([]);
    expect(skipped).toBe(0);
    expect(toAnkiTsv(rows)).toBe("");
  });
});

describe("the exportItems route returns exactly the shape buildAnkiRows consumes", () => {
  // The real route over an in-process Dispatch — proves the CLI's export read lines up with the daemon's
  // contract (the command breaks silently if the field names drift). Mirrors model.test.ts's route check.
  function build(): Dispatch {
    const d = new Dispatch(openDb(":memory:"));
    const S = "s1";
    const send = (method: string, params: Record<string, unknown>, id: string) => {
      const request: DispatchRequest = {
        protocolVersion: PROTOCOL_VERSION,
        callId: id,
        caller: "renderer",
        method,
        params,
        context: { nowMs: 1000, session: S },
      };
      return d.handle(request);
    };
    send("openTrack", { id: "t", topic: "Rust", session: S }, "0");
    send("openSession", { id: S, track: "t" }, "1");
    send(
      "upsertConcept",
      { id: "c1", label: "Borrowing", track: "t", prereqs: [], session: S },
      "2",
    );
    send("openActivity", { id: "a1", session: S, kind: "quiz" }, "3");
    const proposal = (id: string, prompt: string) => ({
      proposal: {
        id,
        graderType: "deterministic" as const,
        prompt,
        body: { format: "mcq" as const, options: ["a", "b"], answerIndex: 0 },
        hints: [
          { level: 1, text: "h1" },
          { level: 2, text: "h2" },
          { level: 3, text: "h3" },
        ],
        artifactRef: { artifact: "prefab" as const, name: "quiz", props: {} },
        conceptLinks: ["c1"],
        activityId: "a1",
      },
      session: S,
    });
    send("propose", proposal("i1", "Which?"), "4");
    send("ratify", { item: "i1", verdict: "kept" }, "5");
    send("schedule", { item: "i1" }, "6");
    // A never-scheduled proposed Item, which must NOT appear in the export.
    send("propose", proposal("i2", "Unscheduled?"), "7");
    return d;
  }

  function exportValue(d: Dispatch, params: Record<string, unknown>, id: string) {
    const r = d.handle({
      protocolVersion: PROTOCOL_VERSION,
      callId: id,
      caller: "renderer",
      method: "exportItems",
      params,
      context: { nowMs: 1000, session: "s1" },
    });
    expect(r.result.outcome).toBe("ok");
    if (r.result.outcome !== "ok") throw new Error("unreachable");
    return ExportItems.parse(r.result.value); // refuses if the route drifts from the contract
  }

  test("the route value parses as ExportItems with only scheduled Items + labels, then builds rows", () => {
    const d = build();
    const parsed = exportValue(d, {}, "e1");
    expect(parsed.items.map((i) => i.id)).toEqual(["i1"]); // proposed i2 excluded
    expect(parsed.labels.c1).toBe("Borrowing");
    const { rows, skipped } = buildAnkiRows(parsed.items, parsed.labels);
    expect(skipped).toBe(0);
    expect(rows).toEqual([{ front: "Which?", back: "a", tags: ["Borrowing"] }]);
  });

  test("track scoping rides the param; an unknown Track exports nothing, never a crash", () => {
    const d = build();
    expect(exportValue(d, { track: "t" }, "e2").items.map((i) => i.id)).toEqual(["i1"]);
    const empty = exportValue(d, { track: "no-such" }, "e3");
    expect(empty.items).toEqual([]);
    expect(empty.labels).toEqual({});
  });
});
