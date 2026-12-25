import { describe, expect, test } from "bun:test";
import { type Digest, KnowledgeOverview, LearnerProfile, TrackState } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, req } from "./helpers";

function setup() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  const digests: Digest[] = [];
  let t = 1_000;
  let id = 0;
  const call = (
    method: string,
    params: unknown,
    caller: "agent" | "renderer" = "renderer",
    session?: string,
  ) => {
    t += 10;
    id += 1;
    return d.handle(req(method, params, t, `c${id}`, session, caller));
  };
  return { db, d, digests, call };
}

describe("Learner Profile, Preferences, Anchors & Cross-Track Knowledge Overview", () => {
  test("preferences and background anchors persist across sessions and appear on TrackState", () => {
    const { d, call } = setup();
    const p1 = call("savePreference", { scope: "global", rule: "teach me visually with diagrams" });
    expect(p1.result.outcome).toBe("ok");
    const a1 = call("saveAnchor", {
      domain: "OS",
      summary: "knows virtual memory & page tables",
    });
    expect(a1.result.outcome).toBe("ok");

    call(
      "learnTrack",
      { track: "track:kv", topic: "PagedAttention", session: "s1" },
      "renderer",
      "s1",
    );
    const stRes = call("trackState", {}, "agent", "s1");
    expect(stRes.result.outcome).toBe("ok");
    if (stRes.result.outcome !== "ok") return;
    const st = TrackState.parse(stRes.result.value);
    expect(st.preferences?.map((p) => p.rule)).toEqual(["teach me visually with diagrams"]);
    expect(st.anchors?.map((a) => a.domain)).toEqual(["OS"]);
    expect(st.guidance?.posture).toBe("calibrate");
    expect(st.guidance?.suggestVisual).toBe(true);

    // Agent can also save preferences/anchors atomically during a tutorTurn (including pure Teach turn).
    const t1 = call(
      "tutorTurn",
      {
        turn: 1,
        plan: [
          { id: "kv-slab", label: "Contiguous KV waste" },
          { id: "paged-blocks", label: "Paged KV blocks", dependsOn: ["kv-slab"] },
          { id: "block-table", label: "Logical to physical table", dependsOn: ["paged-blocks"] },
          { id: "cow-prefix", label: "Prefix sharing CoW", dependsOn: ["block-table"] },
        ],
        explain: "Contiguous allocation pre-reserves max_seq_len per sequence, wasting GPU HBM.",
        explainConcept: "kv-slab",
        explainPicture: {
          kind: "blocks",
          title: "Contiguous vs Paged KV Cache",
          caption: "Contiguous slab wastes reserved tail; paged splits into fixed blocks.",
          rows: [
            {
              label: "Contiguous",
              cells: [
                { text: "used (33)", span: 2, tone: "accent" },
                { text: "wasted (31)", span: 2, tone: "bad" },
              ],
            },
            {
              label: "Paged",
              cells: [
                { text: "P#4 16/16", tone: "good" },
                { text: "P#7 16/16", tone: "good" },
                { text: "P#2 1/16", tone: "warn" },
              ],
            },
          ],
        },
        savePreference: { scope: "global", rule: "use real byte math" },
      },
      "agent",
      "s1",
    );
    expect(t1.result.outcome).toBe("ok");

    const profRes = call("learnerProfile", {});
    expect(profRes.result.outcome).toBe("ok");
    if (profRes.result.outcome !== "ok") return;
    const prof = LearnerProfile.parse(profRes.result.value);
    expect(prof.preferences.map((p) => p.rule)).toEqual([
      "teach me visually with diagrams",
      "use real byte math",
    ]);
    expect(prof.anchors).toHaveLength(1);

    // Removing a preference works cleanly.
    const firstId = prof.preferences[0]?.id ?? "";
    expect(call("removePreference", { id: firstId }).result.outcome).toBe("ok");
    const afterRes = call("learnerProfile", {});
    if (afterRes.result.outcome === "ok") {
      expect(LearnerProfile.parse(afterRes.result.value).preferences).toHaveLength(1);
    }

    // Knowledge overview aggregates across courses cleanly.
    const ovRes = call("knowledgeOverview", {});
    expect(ovRes.result.outcome).toBe("ok");
    if (ovRes.result.outcome === "ok") {
      const ov = KnowledgeOverview.parse(ovRes.result.value);
      expect(ov.inProgress).toHaveLength(4);
      expect(ov.profile.stats.tracks).toBe(1);
    }
    d.disposeSandbox();
  });

  test("in-place clarify keeps open free check mounted, natural MCQ question routes to side without refusing, and mid-flight steering queues safely with ackNotes", () => {
    const { d, digests, call } = setup();
    call(
      "learnTrack",
      { track: "track:bs", topic: "Binary search", session: "s1" },
      "renderer",
      "s1",
    );
    d.subscribe("s1", (dig) => digests.push(dig));

    // Mid-flight steering BEFORE turn 1 lands: queued in session_notes (never dropped!).
    const queued1 = call("answer", { kind: "text", text: "teach me visually" }, "renderer", "s1");
    expect(queued1.result).toEqual({ outcome: "ok", value: { recorded: false, queued: true } });

    // Agent saw 0 notes when it started Turn 1 (`ackNotes: 0`), so Turn 1 must NOT delete the unread note!
    expect(
      call(
        "tutorTurn",
        { turn: 1, ackNotes: 0, plan: PLAN, question: freeQuestion("halving", 2) },
        "agent",
        "s1",
      ).result.outcome,
    ).toBe("ok");
    const st1 = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(st1.pendingNotes).toEqual(["teach me visually"]);

    // Learner asks a clarifying question on the open free check (no prefix needed!).
    expect(
      call(
        "answer",
        { kind: "text", text: "wait why must the array be sorted?", turn: 1 },
        "renderer",
        "s1",
      ).result.outcome,
    ).toBe("ok");
    // Tutor answers with replyAction: "clarify" and acks the 1 steering note -> check #1 stays OPEN!
    expect(
      call(
        "tutorTurn",
        {
          turn: 2,
          ackNotes: 1,
          replyAction: "clarify",
          explain: "Without sorted order, comparing with mid cannot rule out either half.",
        },
        "agent",
        "s1",
      ).result.outcome,
    ).toBe("ok");

    const stAfterClar = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stAfterClar.pendingNotes).toBeUndefined();
    expect(stAfterClar.owed).toBe(false);
    expect(stAfterClar.exchanges[0]?.reply).toBeUndefined();
    expect(stAfterClar.exchanges[0]?.clarifications).toHaveLength(1);
    expect(stAfterClar.exchanges[0]?.clarifications?.[0]?.answer).toContain("Without sorted order");

    // Now learner pivots away from check #1 -> dismissed without penalty, move to MCQ on turn 2.
    call("answer", { kind: "text", text: "actually jump to bounds", turn: 1 }, "renderer", "s1");
    expect(
      call(
        "tutorTurn",
        {
          turn: 2,
          replyAction: "pivot",
          question: {
            concept: "bounds",
            targetLevel: 1,
            form: "recall",
            kind: "mcq",
            text: "How should lo update when arr[mid] < target?",
            options: ["lo = mid + 1", "lo = mid", "hi = mid"],
            answerIndex: 0,
            modelAnswer: "lo = mid + 1",
          },
        },
        "agent",
        "s1",
      ).result.outcome,
    ).toBe("ok");

    // Learner types a natural question on the open MCQ (NO `? ` prefix!) -> side: true, NOT refused, MCQ stays open!
    const mcqSide = call(
      "answer",
      { kind: "text", text: "why not lo = mid? wouldn't that still shrink?", turn: 2 },
      "renderer",
      "s1",
    );
    expect(mcqSide.result).toEqual({
      outcome: "ok",
      value: { recorded: false, side: true, turn: 2 },
    });
    expect(digests.at(-1)).toMatchObject({
      mode: "side",
      text: "why not lo = mid? wouldn't that still shrink?",
    });

    // Learner now answers the still-open MCQ with A -> graded correct in 0ms!
    const mcqAns = call("answer", { kind: "text", text: "A", turn: 2 }, "renderer", "s1");
    expect(mcqAns.result).toMatchObject({
      outcome: "ok",
      value: { recorded: true, verdict: "correct" },
    });
    d.disposeSandbox();
  });

  test("PR #20 review invariants: closing note persisted, finished course reopens on --mastery & review miss, explainConcept A marks A prompted, no side help in capstone", () => {
    const { d, call } = setup();
    const mcq = (concept: string, form: "recall" | "connect" = "recall") => ({
      concept,
      targetLevel: 1,
      form,
      kind: "mcq" as const,
      text: `check ${concept}`,
      options: ["right", "wrong", "nope"],
      answerIndex: 0,
      modelAnswer: "right",
    });

    call(
      "learnTrack",
      { track: "track:rev", topic: "Review invariants", session: "s1", targetLevel: 1 },
      "renderer",
      "s1",
    );

    // 1. explainConcept: "halving" while asking about "bounds" persists explain_concept and marks
    //    the subsequent check on "halving" as prompted (so 2 prompted right answers never raise level!).
    expect(
      call(
        "tutorTurn",
        {
          turn: 1,
          plan: PLAN,
          explainConcept: "halving",
          explain: "Halving discards half the sorted array each step.",
          question: mcq("bounds"),
        },
        "agent",
        "s1",
      ).result.outcome,
    ).toBe("ok");
    call("answer", { kind: "text", text: "A", turn: 1 }, "renderer", "s1");
    call("tutorTurn", { turn: 2, question: mcq("halving") }, "agent", "s1");
    call("answer", { kind: "text", text: "A", turn: 2 }, "renderer", "s1");
    // Second check on halving is ALSO prompted (via explain); level MUST stay 0!
    call(
      "tutorTurn",
      { turn: 3, explain: "Remember halving.", question: mcq("halving") },
      "agent",
      "s1",
    );
    call("answer", { kind: "text", text: "A", turn: 3 }, "renderer", "s1");
    const stMid = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stMid.concepts.find((c) => c.id === "halving")?.level).toBe(0);

    // Reach targetLevel = 1 on every concept cleanly (unprompted checks).
    let turn = 4;
    const answerAnyOpen = () => {
      const st = TrackState.parse(
        (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
      );
      const open = st.exchanges.at(-1);
      if (open && !open.reply && open.turnKind !== "closing") {
        call("answer", { kind: "text", text: "A", turn: open.turn }, "renderer", "s1");
        return true;
      }
      return false;
    };
    for (const c of ["halving", "bounds", "bounds", "invariant", "invariant", "sum", "sum"]) {
      while (answerAnyOpen()) {}
      const st = TrackState.parse(
        (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
      );
      turn = st.turns + 1;
      expect(call("tutorTurn", { turn, question: mcq(c) }, "agent", "s1").result.outcome).toBe(
        "ok",
      );
      call("answer", { kind: "text", text: "A", turn }, "renderer", "s1");
    }
    while (answerAnyOpen()) {}

    // Now in capstone: unprompted completeCourse is REFUSED, and sideQuestion is REFUSED on capstone check!
    const stCap = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stCap.phase).toBe("capstone");
    expect(
      call("tutorTurn", { turn: stCap.turns + 1, completeCourse: true }, "agent", "s1").result
        .outcome,
    ).toBe("refusal");

    // Pose free capstone check -> sideQuestion MUST be refused!
    const capTurn = stCap.turns + 1;
    expect(
      call("tutorTurn", { turn: capTurn, question: freeQuestion("halving", 1) }, "agent", "s1")
        .result.outcome,
    ).toBe("ok");
    expect(
      call("sideQuestion", { question: "give me a hint" }, "renderer", "s1").result.outcome,
    ).toBe("refusal");

    // Answer capstone check with symbol-only answer `<` -> quote check accepts `<` AND closing explain persists!
    call("answer", { kind: "text", text: "<", turn: capTurn }, "renderer", "s1");
    expect(
      call(
        "tutorTurn",
        {
          turn: capTurn + 1,
          grade: {
            verdict: "correct",
            evidence: { matched: ["strict less-than"], missing: [], quote: "<" },
          },
          explain: "Excellent synthesis — course wrapped cleanly!",
        },
        "agent",
        "s1",
      ).result.outcome,
    ).toBe("ok");

    const stDone = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stDone.phase).toBe("done");
    expect(stDone.exchanges.at(-1)?.turnKind).toBe("closing");
    expect(stDone.exchanges.at(-1)?.explain).toBe("Excellent synthesis — course wrapped cleanly!");

    // 2. Reopening via missed reviewCard reopens the completed course back to teach (owed: true)!
    const cards = call("dueCards", {}, "renderer", "s1");
    expect(cards.result.outcome).toBe("ok");
    // Find a card on `halving` (from an unprompted check) and review it wrong!
    const cardRow = d.handle(
      req("exportTrack", { track: "track:rev" }, 999999999, "exp", "s1", "renderer"),
    ).result;
    expect(cardRow.outcome).toBe("ok");
    // Advance clock past FSRS interval so card is due, or directly call reviewCard on the card turn.
    const stBeforeRev = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    const unpromptedCard = stBeforeRev.exchanges.find(
      (e) => e.question?.concept === "invariant" && e.verdict === "correct" && !e.explain,
    );
    expect(unpromptedCard).toBeDefined();
    if (unpromptedCard) {
      const rev = call(
        "reviewCard",
        { track: "track:rev", card: unpromptedCard.turn, reply: { kind: "text", text: "B" } },
        "renderer",
        "s1",
      );
      expect(rev.result.outcome).toBe("ok");
    }
    const stAfterReviewMiss = TrackState.parse(
      (call("trackState", {}, "agent", "s1").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stAfterReviewMiss.phase).toBe("teach");
    expect(stAfterReviewMiss.owed).toBe(true);

    // 3. Raising target via learnTrack(..., targetLevel: 5) (`--mastery`) also clears completion and keeps teach!
    call(
      "learnTrack",
      { track: "track:rev", topic: "Review invariants", session: "s2", targetLevel: 5 },
      "renderer",
      "s2",
    );
    const stMastery = TrackState.parse(
      (call("trackState", {}, "agent", "s2").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stMastery.targetLevel).toBe(5);
    expect(stMastery.phase).toBe("teach");
    expect(stMastery.owed).toBe(true);
    d.disposeSandbox();
  });
});
