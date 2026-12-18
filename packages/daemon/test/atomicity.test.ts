import { describe, expect, test } from "bun:test";
import type { Digest } from "@tuitor/schemas";
import { Dispatch, openDb } from "../src/index";
import { freeQuestion, PLAN, req } from "./helpers";

// The Journal row that records a Dispatch call must commit or roll back together with the state
// change it records ("records it in one transaction"). A journal-append failure must never leave a
// committed-but-unjournaled mutation, must push nothing (pushes are staged until the commit), and
// must never throw out of handle() into the socket callback: it surfaces as a loud internal-error
// response. These tests make journal.append throw and assert all three.

// A lesson with turn 1 asked, so the learner's reply is a real write.
function seeded() {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  d.handle(
    req("learnTrack", { track: "t", topic: "Search", session: "s" }, 1000, "c0", "s", "renderer"),
  );
  d.handle(
    req("tutorTurn", { turn: 1, plan: PLAN, question: freeQuestion("halving") }, 1001, "c1", "s"),
  );
  const reply = () =>
    db.query<{ reply: string | null }, []>("SELECT reply FROM turns WHERE n = 1").get()?.reply ??
    null;
  return { db, d, reply };
}

describe("Journal append is atomic with the state change it records", () => {
  test("a journal-append failure rolls the reply back, pushes nothing, and returns an error", () => {
    const { d, reply } = seeded();
    const woke: Digest[] = [];
    const pushed: unknown[] = [];
    d.subscribe("s", (dg) => woke.push(dg));
    d.subscribeLive("s", (op) => pushed.push(op));
    d.journal.append = () => {
      throw new Error("disk full");
    };
    let res: ReturnType<Dispatch["handle"]> | undefined;
    expect(() => {
      res = d.handle(req("answer", { kind: "text", text: "left" }, 2000, "c2", "s", "renderer"));
    }).not.toThrow();
    expect(res?.result.outcome).toBe("error");
    expect(reply()).toBeNull();
    expect(woke).toHaveLength(0);
    expect(pushed).toHaveLength(0);
  });

  test("with a working journal the same reply commits, wakes and pushes", () => {
    const { d, reply } = seeded();
    const woke: Digest[] = [];
    const pushed: unknown[] = [];
    d.subscribe("s", (dg) => woke.push(dg));
    d.subscribeLive("s", (op) => pushed.push(op));
    const res = d.handle(
      req("answer", { kind: "text", text: "left" }, 2000, "c2", "s", "renderer"),
    );
    expect(res.result.outcome).toBe("ok");
    expect(reply()).not.toBeNull();
    expect(woke).toHaveLength(1);
    expect(pushed).toHaveLength(1);
  });
});
