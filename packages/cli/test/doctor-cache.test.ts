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
  cacheBroken,
  readCacheHealth,
} from "../src/doctor";

// The doctor CACHE section (ADR-0011 economics made measurable). Three honest outcomes, each
// exercised with fixture usage payloads: a measured hit ratio (healthy), a WARNING when the cache
// never hit across turns (the frozen-prefix promise is being broken), and "provider reports no
// cache telemetry" when the payloads carried no cache fields — never a faked number. The journal
// read is exercised against a real fixture SQLite DB (the same table shape the daemon writes).

const UNCONFIGURED: CodexAuthStatus = {
  provider: "openai-codex",
  configured: false,
  status: { configured: false },
};

// Fixture usage payloads, shaped exactly as the agent journals them via reportUsage.
// Healthy: turn 1 writes the prefix into the cache, turns 2-3 read it back (the ADR-0011 shape).
const HEALTHY: UsageReport[] = [
  { inputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 48_000 },
  { inputTokens: 900, outputTokens: 300, cacheReadTokens: 48_000, cacheWriteTokens: 1200 },
  { inputTokens: 700, outputTokens: 250, cacheReadTokens: 49_200, cacheWriteTokens: 900 },
];
// Broken: every turn re-bills the full prefix — reads stay 0 while writes repeat.
const BROKEN: UsageReport[] = [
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
  test("healthy cache: most input-side tokens read from cache, no warning", () => {
    const health = analyzeCacheHealth(HEALTHY);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(health.turns).toBe(3);
    expect(health.readTokens).toBe(97_200);
    expect(health.hitRatio).toBeGreaterThan(0.6);
    expect(cacheBroken(health)).toBe(false);
  });

  test("broken cache: 0 reads across turns is measured AND flagged broken", () => {
    const health = analyzeCacheHealth(BROKEN);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(health.readTokens).toBe(0);
    expect(health.hitRatio).toBe(0);
    expect(cacheBroken(health)).toBe(true);
  });

  test("a single turn with 0 reads is NOT broken (the first turn always writes the cache)", () => {
    const health = analyzeCacheHealth([HEALTHY[0] as UsageReport]);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(cacheBroken(health)).toBe(false);
  });

  test("no cache fields on any report reads as no-telemetry, never a fake 0%", () => {
    expect(analyzeCacheHealth(NO_TELEMETRY)).toEqual({ kind: "no-telemetry", turns: 2 });
  });

  test("no reports at all reads as no-usage", () => {
    expect(analyzeCacheHealth([])).toEqual({ kind: "no-usage" });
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

  test("a healthy cache prints the measured share, no warning", () => {
    const r = buildDoctorReport({}, status(analyzeCacheHealth(HEALTHY)));
    expect(r).toContain("CACHE");
    expect(r).toContain("of input tokens read from cache");
    expect(r).toContain("last session, 3 turns");
    expect(r).not.toContain("WARNING");
  });

  test("a broken cache prints the honest warning naming the frozen-prefix promise", () => {
    const r = buildDoctorReport({}, status(analyzeCacheHealth(BROKEN)));
    expect(r).toContain("0% of input tokens read from cache");
    expect(r).toContain("WARNING: the cache never hit");
    expect(r).toContain("re-billed the");
    expect(r).toContain("frozen tool list, append-only context");
  });

  test("missing provider telemetry is said outright, never rendered as a number", () => {
    const r = buildDoctorReport({}, status(analyzeCacheHealth(NO_TELEMETRY)));
    expect(r).toContain("provider reports no cache telemetry");
    expect(r).not.toContain("% of input tokens");
  });

  test("no recorded usage yet prints the honest empty state", () => {
    const r = buildDoctorReport({}, status({ kind: "no-usage" }));
    expect(r).toContain("no session usage recorded yet");
  });

  test("an unreadable journal REPORTS the error (never swallowed, never thrown)", () => {
    const r = buildDoctorReport(
      {},
      status({ kind: "unreadable", detail: "file is not a database" }),
    );
    expect(r).toContain("could not read the journal — file is not a database");
  });

  test("a status without a cache read prints no CACHE section (pure-formatter callers unchanged)", () => {
    const r = buildDoctorReport({}, { provider: "anthropic", codex: UNCONFIGURED });
    expect(r).not.toContain("CACHE");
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
      // An older session with a healthy cache must not mask the newest session's broken one.
      ...HEALTHY.map((report) => ({ session: "old-session", report })),
      ...BROKEN.map((report) => ({ session: "new-session", report })),
    ]);
    const health = readCacheHealth(dbPath);
    if (health.kind !== "measured") throw new Error(`expected measured, got ${health.kind}`);
    expect(health.readTokens).toBe(0);
    expect(cacheBroken(health)).toBe(true);
  });

  test("a journal with usage but no cache fields reads as no-telemetry", () => {
    const dbPath = join(dir, "tuitor.db");
    makeJournal(
      dbPath,
      NO_TELEMETRY.map((report) => ({ session: "s1", report })),
    );
    expect(readCacheHealth(dbPath)).toEqual({ kind: "no-telemetry", turns: 2 });
  });

  test("a missing DB is a fresh install: no-usage, no error", () => {
    expect(readCacheHealth(join(dir, "absent.db"))).toEqual({ kind: "no-usage" });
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
