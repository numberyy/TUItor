import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db";

// WAL must actually engage for a file DB (finding): the PRAGMA result is read back and asserted,
// so a filesystem that silently downgrades WAL fails loudly rather than running on a different
// durability mode that clean-shutdown checkpointing and crash recovery do not expect.
describe("openDb asserts WAL for file-backed DBs (finding)", () => {
  test("a file DB reports journal_mode = wal", () => {
    const dir = mkdtempSync(join(tmpdir(), "tuitor-wal-"));
    try {
      const db = openDb(join(dir, "store.db"));
      const mode = db
        .query<{ journal_mode: string }, []>("PRAGMA journal_mode;")
        .get()
        ?.journal_mode?.toLowerCase();
      expect(mode).toBe("wal");
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
