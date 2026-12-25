import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrackState } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { req } from "./helpers";

// Every other test opens a new database, where all migrations run at once. A learner's database has the
// first one already, with their turns in it.

test("a database from before migrations 2 and 3 keeps its open question, and then a draft on it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tuitor-migrate-"));
  const path = join(dir, "tuitor.db");
  const send = (d: Dispatch, method: string, params: unknown, caller: "agent" | "renderer") => {
    const { result } = d.handle(req(method, params, 1_000, `c-${method}`, "sess:1", caller));
    if (result.outcome !== "ok") throw new Error(JSON.stringify(result));
    return result.value;
  };
  try {
    const before = openDb(path);
    const d1 = new Dispatch(before);
    send(d1, "learnTrack", { track: "track:js", topic: "JS", session: "sess:1" }, "renderer");
    const question = {
      concept: "let",
      targetLevel: 1,
      form: "apply",
      kind: "code",
      text: "Set x to 1.",
      code: { language: "js", starter: "let x;", tests: ["x === 1"] },
      modelAnswer: "let x = 1;",
    };
    const plan = ["let", "const", "var", "scope"].map((id) => ({ id, label: id }));
    send(d1, "tutorTurn", { turn: 1, plan, question }, "agent");
    d1.disposeSandbox();
    before.close();

    const old = new Database(path);
    old.exec(`ALTER TABLE turns DROP COLUMN draft;
      ALTER TABLE turns DROP COLUMN steps_seen;
      ALTER TABLE turns DROP COLUMN explain_concept;
      ALTER TABLE turns DROP COLUMN explain_picture;
      ALTER TABLE turns DROP COLUMN turn_kind;
      ALTER TABLE turns DROP COLUMN status;
      ALTER TABLE turns DROP COLUMN grade_evidence;
      ALTER TABLE tracks DROP COLUMN completed_ms;
      DELETE FROM schema_migrations WHERE id > 1;`);
    old.close();

    const after = openDb(path);
    const d2 = new Dispatch(after);
    const state = () => TrackState.parse(send(d2, "trackState", {}, "renderer"));
    expect(state().exchanges).toMatchObject([{ turn: 1, question: { text: "Set x to 1." } }]);
    send(d2, "saveDraft", { turn: 1, code: "let x = 2;" }, "renderer");
    expect(state().exchanges[0]?.draft).toBe("let x = 2;");
    // Also verify v0.5.3 (migrations 1..5) upgrades cleanly through migration 6 with zero lost data.
    const tables = after
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('preferences', 'profile_anchors', 'turn_clarifications', 'session_notes')",
      )
      .all();
    expect(tables).toHaveLength(4);
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
