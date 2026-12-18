import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveOldGeneration, OLD_GENERATION_FILE, openDb } from "../src/db";
import { runDaemon } from "../src/main";

// A data dir from before the Socratic loop holds a database of the older generation (it has an
// `items` table). The daemon moves it aside at startup and starts a fresh one; it never overwrites an
// archive that already exists, and it leaves a current database alone.

let dir: string;
let dbPath: string;
let archive: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tuitor-archive-"));
  dbPath = join(dir, "tuitor.db");
  archive = join(dir, OLD_GENERATION_FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// An older-generation database, in WAL mode like every file the daemon wrote.
function writeOldDb(path: string) {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('old-item');");
  db.close();
}

const tables = (path: string) => {
  const db = new Database(path, { readonly: true });
  const names = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    )
    .all()
    .map((r) => r.name);
  db.close();
  return names;
};

describe("archiveOldGeneration", () => {
  test("moves an older-generation database aside, its rows intact, and the daemon starts fresh", async () => {
    writeOldDb(dbPath);
    const daemon = await runDaemon({ ...process.env, TUITOR_DATA_DIR: dir });
    await daemon.stop();
    const old = new Database(archive, { readonly: true });
    expect(old.query("SELECT id FROM items").all()).toEqual([{ id: "old-item" }]);
    old.close();
    expect(tables(dbPath)).toContain("turns");
    expect(tables(dbPath)).not.toContain("items");
  });

  test("an archive that already exists is never overwritten: the daemon does not start", async () => {
    writeOldDb(dbPath);
    writeOldDb(archive);
    await expect(runDaemon({ ...process.env, TUITOR_DATA_DIR: dir })).rejects.toThrow(
      "already exists",
    );
    expect(tables(dbPath)).toContain("items");
    expect(tables(archive)).toContain("items");
  });

  test("a current database and a missing one are left alone", () => {
    archiveOldGeneration(dbPath);
    expect(existsSync(dbPath)).toBe(false);
    openDb(dbPath).close();
    archiveOldGeneration(dbPath);
    expect(existsSync(archive)).toBe(false);
    expect(tables(dbPath)).toContain("turns");
  });
});
