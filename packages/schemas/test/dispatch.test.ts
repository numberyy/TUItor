import { describe, expect, test } from "bun:test";
import {
  DispatchContext,
  DispatchRequest,
  type DispatchRequest as DispatchRequestType,
  DispatchResponse,
  PROTOCOL_VERSION,
  Refusal,
} from "@tuitor/schemas";

// Dispatch envelope depth (doc 6 §3). The envelope carries the protocol version as a literal,
// so a mismatched version fails parse and the handshake refuses the connection — that is the
// version gate. The injected clock/seed live in the context; harness logic never reads them
// ambiently (ADR-0010), so the context shape pins their bounds.

const REQUEST: DispatchRequestType = {
  protocolVersion: PROTOCOL_VERSION,
  callId: "c1",
  caller: "renderer",
  method: "answer",
  params: { kind: "text", text: "hi" },
  context: { nowMs: 1000 },
};

describe("DispatchRequest — protocol version is a pinned literal", () => {
  test("the current version round-trips", () => {
    expect(DispatchRequest.parse(REQUEST)).toEqual(REQUEST);
  });

  test("a future version is refused (the version gate)", () => {
    expect(
      DispatchRequest.safeParse({ ...REQUEST, protocolVersion: PROTOCOL_VERSION + 1 }).success,
    ).toBe(false);
  });

  test("a missing version is refused", () => {
    const { protocolVersion: _v, ...rest } = REQUEST;
    expect(DispatchRequest.safeParse(rest).success).toBe(false);
  });

  test("an unknown caller is refused (the closed Caller enum)", () => {
    expect(DispatchRequest.safeParse({ ...REQUEST, caller: "stranger" }).success).toBe(false);
  });

  for (const caller of ["renderer", "agent", "mcp"] as const) {
    test(`the ${caller} caller is accepted`, () => {
      expect(DispatchRequest.safeParse({ ...REQUEST, caller }).success).toBe(true);
    });
  }
});

describe("DispatchContext — the injected clock and randomness (ADR-0010)", () => {
  test("a non-negative integer nowMs at zero is accepted", () => {
    expect(DispatchContext.safeParse({ nowMs: 0 }).success).toBe(true);
  });

  test("a negative nowMs is refused (the clock never runs backward of zero)", () => {
    expect(DispatchContext.safeParse({ nowMs: -1 }).success).toBe(false);
  });

  test("a fractional nowMs is refused", () => {
    expect(DispatchContext.safeParse({ nowMs: 1.5 }).success).toBe(false);
  });

  test("seed and session are optional (pre-session calls carry neither)", () => {
    expect(DispatchContext.safeParse({ nowMs: 5 }).success).toBe(true);
    expect(DispatchContext.safeParse({ nowMs: 5, seed: 42, session: "s1" }).success).toBe(true);
  });
});

describe("DispatchResponse — ok vs refusal is a closed outcome union", () => {
  test("an ok response round-trips", () => {
    const r = {
      protocolVersion: PROTOCOL_VERSION,
      callId: "c1",
      elapsedMs: 2,
      result: { outcome: "ok" as const, value: { recorded: false } },
    };
    expect(DispatchResponse.parse(r)).toEqual(r);
  });

  test("a refusal response round-trips (a Refusal is a value, not an error)", () => {
    const r = {
      protocolVersion: PROTOCOL_VERSION,
      callId: "c1",
      elapsedMs: 2,
      result: {
        outcome: "refusal" as const,
        refusal: {
          refused: "reveal",
          reason: "no attempt on i1",
          permitted: [{ method: "hint", description: "hint level 1 available" }],
        },
      },
    };
    expect(DispatchResponse.parse(r)).toEqual(r);
  });

  test("an unknown outcome is refused", () => {
    expect(
      DispatchResponse.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        callId: "c1",
        elapsedMs: 0,
        result: { outcome: "error" },
      }).success,
    ).toBe(false);
  });

  test("a negative elapsedMs is refused", () => {
    expect(
      DispatchResponse.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        callId: "c1",
        elapsedMs: -1,
        result: { outcome: "ok", value: null },
      }).success,
    ).toBe(false);
  });
});

describe("Refusal — the permitted-alternatives shape", () => {
  test("a Refusal may carry zero permitted alternatives (a flat no)", () => {
    expect(Refusal.safeParse({ refused: "x", reason: "y", permitted: [] }).success).toBe(true);
  });

  test("a permitted alternative needs both method and description", () => {
    expect(
      Refusal.safeParse({ refused: "x", reason: "y", permitted: [{ method: "hint" }] }).success,
    ).toBe(false);
  });
});
