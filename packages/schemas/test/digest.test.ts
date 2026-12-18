import { describe, expect, test } from "bun:test";
import { DIGEST_VERSION, Digest, SessionPosture } from "@tuitor/schemas";

// The Digest wakes the agent with the learner's words (version 2: the old event summary is gone).

describe("Digest", () => {
  test("a Digest carries the version, the session and the learner's words", () => {
    const d: Digest = { version: DIGEST_VERSION, session: "s", text: "just tell me" };
    expect(Digest.parse(d)).toEqual(d);
  });

  test("an older Digest version is refused", () => {
    expect(Digest.safeParse({ version: 1, session: "s", text: "hi" }).success).toBe(false);
  });

  test("an unknown posture is refused (closed vocabulary, never a free-form intent)", () => {
    expect(SessionPosture.safeParse("explore").success).toBe(false);
  });
});
