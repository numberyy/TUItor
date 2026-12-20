import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexAuthStatus } from "@tuitor/agent";
import type { UsageReport } from "@tuitor/schemas";
import {
  analyzeCacheHealth,
  buildDoctorReport,
  type CacheHealth,
  readCacheHealth,
} from "../src/doctor";

// The doctor CACHE section, with fixture usage payloads: the share of input tokens read from the
// provider's cache, and "provider reports no cache telemetry" when the payloads carried no cache fields,
// never a faked number. The journal read is exercised against a real fixture SQLite DB (the same table
// shape the daemon writes).

const UNCONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: false,
};

// Fixture usage payloads, shaped exactly as the agent journals them via reportUsage.
// Turn 1 writes the prompt into the cache, turns 2-3 read it back.
const HEALTHY: UsageReport[] = [
  { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 48_000 },
  { inputTokens: 900, outputTokens: 300, cacheReadTokens: 48_000, cacheWriteTokens: 1200 },
  { inputTokens: 700, outputTokens: 250, cacheReadTokens: 49_200, cacheWriteTokens: 900 },
];
// No turn reads from the cache.
const NEVER_READ: UsageReport[] = [
  { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 48_000 },
  { inputTokens: 900, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 48_500 },
  { inputTokens: 700, outputTokens: 250, cacheReadTokens: 0, cacheWriteTokens: 49_000 },
];
// No telemetry: the provider payload exposed no cache fields at all.
const NO_TELEMETRY: UsageReport[] = [
  { inputTokens: 50_000, outputTokens: 200, costUsd: 0.05 },
  { inputTokens: 51_000, outputTokens: 300, costUsd: 0.05 },
];

describe("analyzeCacheHealth — fixture usage payloads", () => {
  test("most input-side tokens read from cache", () => {
    const health = analyzeCacheHealth(HEALTHY);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(health.turns).toBe(3);
    expect(health.readTokens).toBe(97_200);
    expect(health.hitRatio).toBeGreaterThan(0.6);
  });

  test("no cache fields on any report reads as no-telemetry, never a fake 0%", () => {
    expect(analyzeCacheHealth(NO_TELEMETRY)).toEqual({ kind: "no-telemetry", turns: 2 });
  });

  test("all-zero telemetry has no denominator — degrades to no-telemetry, not a fabricated ratio", () => {
    const zeros: UsageReport[] = [
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ];
    expect(analyzeCacheHealth(zeros).kind).toBe("no-telemetry");
  });
});

describe("buildDoctorReport — the CACHE section", () => {
  const status = (cache: CacheHealth) => ({
    provider: "anthropic",
    codex: UNCONFIGURED,
    cache,
  });

  test("a measured cache prints its share in one line, also when nothing was read", () => {
    const healthy = buildDoctorReport({}, status(analyzeCacheHealth(HEALTHY)));
    expect(healthy).toContain("CACHE\n  prompt cache (last session, 3 turns): 65% of input");
    const never = buildDoctorReport({}, status(analyzeCacheHealth(NEVER_READ)));
    expect(never).toContain("0% of input tokens read from cache");
    expect(never).not.toContain("WARNING");
  });

  test("missing provider telemetry is said outright, never rendered as a number", () => {
    const r = buildDoctorReport({}, status(analyzeCacheHealth(NO_TELEMETRY)));
    expect(r).toContain("provider reports no cache telemetry");
    expect(r).not.toContain("% of input tokens");
  });

  test("an unreadable journal REPORTS the error (never swallowed, never thrown)", () => {
    const r = buildDoctorReport(
      {},
      status({ kind: "unreadable", detail: "file is not a database" }),
    );
    expect(r).toContain("could not read the journal — file is not a database");
  });
});

describe("readCacheHealth — the journal read", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tuitor-doctor-cache-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // A fixture journal with the daemon's table shape (db.ts DDL, the columns doctor queries).
  function makeJournal(dbPath: string, rows: { session: string; report: UsageReport }[]): void {
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE journal (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT,
        recorded_ms INTEGER NOT NULL,
        caller      TEXT NOT NULL,
        method      TEXT NOT NULL,
        request     TEXT NOT NULL,
        response    TEXT
      );`,
    );
    const insert = db.query(
      `INSERT INTO journal (session_id, recorded_ms, caller, method, request, response)
       VALUES (?, ?, 'agent', 'reportUsage', ?, NULL)`,
    );
    rows.forEach((row, i) => {
      const request = {
        protocolVersion: 1,
        callId: `c${i}`,
        caller: "agent",
        method: "reportUsage",
        params: row.report,
      };
      insert.run(row.session, i, JSON.stringify(request));
    });
    db.close();
  }

  test("reads the MOST RECENT session's reports only", () => {
    const dbPath = join(dir, "tuitor.db");
    makeJournal(dbPath, [
      // An older session with a good share must not mask the newest session, which read nothing.
      ...HEALTHY.map((report) => ({ session: "old-session", report })),
      ...NEVER_READ.map((report) => ({ session: "new-session", report })),
    ]);
    const health = readCacheHealth(dbPath);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(health.readTokens).toBe(0);
  });

  test("a journal with no reportUsage rows reads as no-usage", () => {
    const dbPath = join(dir, "tuitor.db");
    makeJournal(dbPath, []);
    expect(readCacheHealth(dbPath)).toEqual({ kind: "no-usage" });
  });

  test("an unreadable file becomes an unreadable REPORT, never a throw", () => {
    const dbPath = join(dir, "garbage.db");
    writeFileSync(dbPath, "this is not a sqlite database at all");
    const health = readCacheHealth(dbPath);
    expect(health.kind).toBe("unreadable");
  });
});
