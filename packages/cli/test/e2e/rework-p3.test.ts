import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Learner, PLAN } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

test("PR 3 end-to-end: --dir unlocks on-demand search_files + read_file (while blocking .env) and second course unlocks recall_knowledge", async () => {
  learner.signIn();
  const repo = mkdtempSync(join(tmpdir(), "tuitor-e2e-p3-"));
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(
    join(repo, "src", "paged_kv.py"),
    [
      "BLOCK_SIZE = 16",
      "def block_coords(token_pos: int):",
      "    return token_pos // BLOCK_SIZE, token_pos % BLOCK_SIZE",
    ].join("\n"),
  );
  writeFileSync(join(repo, ".env"), "OPENAI_API_KEY=sk-never-leak\n");

  try {
    learner.replies.push(
      // Step 1: Model calls search_files + read_file on allowed file AND tries to read `.env` (blocked!)
      {
        toolCalls: [
          { name: "search_files", arguments: { query: "BLOCK_SIZE" } },
          { name: "read_file", arguments: { path: "src/paged_kv.py", startLine: 1, endLine: 3 } },
          { name: "read_file", arguments: { path: ".env" } },
        ],
      },
      // Step 2: Model emits tutor_turn grounded in the read file
      {
        turn: {
          plan: PLAN,
          explainConcept: "shape",
          explain:
            "Look at `block_coords` in `src/paged_kv.py`: integer division finds the logical block.",
          question: {
            concept: "shape",
            targetLevel: 2,
            form: "predict",
            kind: "free",
            snippet: {
              language: "python",
              filename: "src/paged_kv.py",
              startLine: 1,
              highlightLines: [3],
              code: "BLOCK_SIZE = 16\ndef block_coords(token_pos: int):\n    return token_pos // BLOCK_SIZE, token_pos % BLOCK_SIZE",
            },
            text: "What tuple does block_coords(37) return?",
            rubric: ["computes 37 // 16 = 2", "computes 37 % 16 = 5"],
            modelAnswer: "(2, 5)",
          },
        },
      },
    );

    const lesson = learner.run(["learn", "Paged KV code", "--dir", repo], { cols: 140, rows: 44 });
    await lesson.shows("src/paged_kv.py:1–3 (python)", "What tuple does block_coords(37) return?");

    // `--dir` does NOT pre-stuff full directory contents into Turn 1's prompt (0 upfront bloat!).
    const req1Text = JSON.stringify(learner.requests[0]?.body.input);
    expect(req1Text).not.toContain("Course sources (cite lines with question.sourceRef):");

    // Verify request #2 received the verbatim file slice AND the refusal for `.env` (never the secret!)
    const req2Text = JSON.stringify(learner.requests[1]?.body.input);
    expect(req2Text).toContain("return token_pos // BLOCK_SIZE");
    expect(req2Text).toContain("blocked dotfile or secret");
    expect(req2Text).not.toContain("sk-never-leak");

    // In-lesson `/read /etc` is refused loudly; `/read <safe file>` grants read-only session access!
    lesson.say("/read /etc");
    await lesson.shows("Path not allowed:");
    lesson.say(`/read ${join(repo, "src", "paged_kv.py")}`);
    await lesson.shows("Allowed local path for this session (read-only):");
    await lesson.quit();

    // Start a SECOND course -> `hasOtherTracks: true` exposes `recall_knowledge`!
    learner.replies.push(
      { toolCalls: [{ name: "recall_knowledge", arguments: { query: "Paged KV" } }] },
      {
        turn: {
          plan: PLAN,
          explainConcept: "shape",
          explain: "Building on your Paged KV course, FlashAttention tiles attention in SRAM.",
        },
      },
    );
    const second = learner.run(["learn", "FlashAttention"], { cols: 140, rows: 44 });
    await second.shows("Building on your Paged KV course, FlashAttention tiles attention in SRAM.");
    const req4Text = JSON.stringify(learner.requests[3]?.body.input);
    expect(req4Text).toContain("Paged KV code");
    await second.quit();
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}, 60_000);
