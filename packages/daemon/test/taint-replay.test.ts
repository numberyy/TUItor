import { expect, test } from "bun:test";
import { Dispatch, openDb, verify } from "../src/index";
import { HINTS, MCQ, REF, req } from "./helpers";

// Verification replay must reconstruct session restriction (ADR-0010 + ADR-0027): an explicit
// restrictSession row is re-driven so a later restriction-bearing response (here a runCode run's
// provenance) replays byte-identically. Regression for the bug where verify() returned before
// applying restrictSession, leaving the replayed session Trusted where the recording was Restricted.
test("a Restricted session's runCode provenance replays byte-identically", () => {
  const db = openDb(":memory:");
  const d = new Dispatch(db);
  const S = "s";
  d.handle(req("openTrack", { id: "t", topic: "JS", session: S }, 1, "c1", S));
  d.handle(req("openSession", { id: S, track: "t" }, 2, "c2", S));
  d.handle(
    req("upsertConcept", { id: "c", label: "C", track: "t", prereqs: [], session: S }, 3, "c3", S),
  );
  d.handle(req("openActivity", { id: "a", session: S, kind: "quiz" }, 4, "c4", S));
  d.handle(
    req(
      "propose",
      {
        proposal: {
          id: "i1",
          graderType: "deterministic",
          prompt: "Q",
          body: MCQ,
          hints: HINTS,
          artifactRef: REF,
          conceptLinks: ["c"],
          activityId: "a",
        },
        session: S,
      },
      5,
      "c5",
      S,
    ),
  );
  d.handle(
    req(
      "restrictSession",
      { session: S, cause: { origin: "paste", detail: "big paste" } },
      6,
      "c6",
      S,
    ),
  );
  d.handle({
    protocolVersion: 1,
    callId: "rc",
    caller: "renderer",
    method: "runCode",
    params: { source: "1+1", language: "js" },
    context: { nowMs: 7, seed: 7, session: S },
  });
  d.disposeSandbox();

  const result = verify(d.journal.all());
  expect(result.ok).toBe(true);
});
