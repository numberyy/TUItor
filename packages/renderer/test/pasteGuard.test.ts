import { describe, expect, test } from "bun:test";
import { PASTE_HEURISTIC_CHARS } from "@tuitor/schemas";
import { guardPaste, PasteGuard } from "../src/index";
import { ScriptedClient } from "./helpers";

// Paste-restriction UX (roadmap 01; ADR-0027). The heuristic is accident-prevention, not a security
// boundary — so the test pins the three things that matter: the boundary is inclusive (exactly
// the threshold prompts), a confirmed paste restricts through Dispatch with a `paste` cause, and a
// declined paste makes no Dispatch call at all (the Trusted path stays byte-clean). Confirm is
// injected, so no terminal is needed.

const yes = async () => true;
const no = async () => false;

describe("large-paste heuristic boundary", () => {
  test("a chunk one char under the threshold does not prompt or restrict", async () => {
    const client = new ScriptedClient();
    const restricted = await guardPaste(client, "x".repeat(PASTE_HEURISTIC_CHARS - 1), yes);
    expect(restricted).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  });

  test("a chunk exactly at the threshold prompts (inclusive boundary)", async () => {
    const client = new ScriptedClient();
    const restricted = await guardPaste(client, "x".repeat(PASTE_HEURISTIC_CHARS), yes);
    expect(restricted).toBe(true);
    expect(client.count("restrictSession")).toBe(1);
  });
});

describe("confirm gates the restriction", () => {
  test("a confirmed large paste restricts the session through Dispatch with a paste cause", async () => {
    const client = new ScriptedClient();
    const restricted = await guardPaste(client, "y".repeat(PASTE_HEURISTIC_CHARS + 50), yes);
    expect(restricted).toBe(true);
    const call = client.last("restrictSession");
    expect(call).toBeDefined();
    const cause = call?.params.cause as { origin: string };
    expect(cause.origin).toBe("paste");
  });

  test("declining the paste prompt leaves the session Trusted (no Dispatch call)", async () => {
    const client = new ScriptedClient();
    const restricted = await guardPaste(client, "z".repeat(PASTE_HEURISTIC_CHARS + 1), no);
    expect(restricted).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  });

  test("a sub-threshold chunk never even asks (confirm is not called)", async () => {
    const client = new ScriptedClient();
    let asked = false;
    await guardPaste(client, "short", async () => {
      asked = true;
      return true;
    });
    expect(asked).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  });
});

describe("PasteGuard accumulates multi-chunk pastes (bracketed-paste reality)", () => {
  const half = Math.ceil(PASTE_HEURISTIC_CHARS / 2);
  const yes = async () => true;
  const no = async () => false;

  test("two sub-threshold chunks of one paste are measured whole and trip the heuristic", async () => {
    const client = new ScriptedClient();
    const guard = new PasteGuard(client, yes);
    // Each fragment alone is under the threshold; together they cross it. Measured per-fragment
    // this would slip through silently — the whole-buffer measurement is the fix.
    guard.append("a".repeat(half));
    guard.append("b".repeat(half));
    const restricted = await guard.flush();
    expect(restricted).toBe(true);
    expect(client.count("restrictSession")).toBe(1);
    const cause = client.last("restrictSession")?.params.cause as { detail: string };
    expect(cause.detail).toContain(`${half * 2}-char paste`);
  });

  test("exactly-at-boundary across fragments prompts (inclusive boundary)", async () => {
    const client = new ScriptedClient();
    const guard = new PasteGuard(client, yes);
    guard.append("x".repeat(PASTE_HEURISTIC_CHARS - 1));
    guard.append("y"); // total === PASTE_HEURISTIC_CHARS
    expect(await guard.flush()).toBe(true);
    expect(client.count("restrictSession")).toBe(1);
  });

  test("a small whole paste does not prompt or restrict", async () => {
    const client = new ScriptedClient();
    const guard = new PasteGuard(client, yes);
    guard.append("tiny");
    expect(await guard.flush()).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  });

  test("declining a large multi-chunk paste makes no Dispatch call", async () => {
    const client = new ScriptedClient();
    const guard = new PasteGuard(client, no);
    guard.append("a".repeat(half));
    guard.append("b".repeat(half));
    expect(await guard.flush()).toBe(false);
    expect(client.count("restrictSession")).toBe(0);
  });

  test("flush resets the buffer — a later small paste is not re-measured with the old one", async () => {
    const client = new ScriptedClient();
    const guard = new PasteGuard(client, yes);
    guard.append("a".repeat(PASTE_HEURISTIC_CHARS));
    expect(await guard.flush()).toBe(true);
    guard.append("tiny");
    expect(await guard.flush()).toBe(false);
    expect(client.count("restrictSession")).toBe(1); // only the first paste restricted
  });
});
