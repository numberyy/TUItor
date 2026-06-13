import { describe, expect, test } from "bun:test";
import { HandshakeReply, Hello, PROTOCOL_VERSION, Subscribe, Welcome } from "@tuitor/schemas";

// Socket transport depth (ADR-0003; doc 6 §4). Every connection opens with a protocol-version
// handshake: the client's Hello carries any integer (so an old client can be told the gap), but
// the Welcome and the HandshakeRefusal carry the daemon's pinned version literal — a version
// mismatch is a clean structured refusal, never a crash.

describe("Hello — the client's opening frame", () => {
  test("a Hello with the current version parses", () => {
    expect(Hello.parse({ kind: "hello", protocolVersion: PROTOCOL_VERSION })).toEqual({
      kind: "hello",
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  test("a Hello may carry a stale version integer (so the daemon can report the gap)", () => {
    // The Hello is deliberately lenient on the integer; the daemon decides accept/refuse.
    expect(Hello.safeParse({ kind: "hello", protocolVersion: PROTOCOL_VERSION + 1 }).success).toBe(
      true,
    );
  });

  test("a non-integer version is refused", () => {
    expect(Hello.safeParse({ kind: "hello", protocolVersion: 1.5 }).success).toBe(false);
  });

  test("the wrong frame kind is refused", () => {
    expect(Hello.safeParse({ kind: "subscribe", protocolVersion: 1 }).success).toBe(false);
  });
});

describe("Welcome — the daemon's accept frame pins its version", () => {
  test("the daemon's own version round-trips", () => {
    expect(Welcome.parse({ kind: "welcome", protocolVersion: PROTOCOL_VERSION })).toEqual({
      kind: "welcome",
      protocolVersion: PROTOCOL_VERSION,
    });
  });

  test("a Welcome claiming a different version is refused (the literal is pinned)", () => {
    expect(
      Welcome.safeParse({ kind: "welcome", protocolVersion: PROTOCOL_VERSION + 1 }).success,
    ).toBe(false);
  });
});

describe("HandshakeReply — welcome and refusal are a closed union", () => {
  test("a welcome reply demultiplexes by kind", () => {
    const reply = HandshakeReply.parse({ kind: "welcome", protocolVersion: PROTOCOL_VERSION });
    expect(reply.kind).toBe("welcome");
  });

  test("a handshake refusal carries the daemon version and a structured Refusal", () => {
    const refusal = {
      kind: "handshake_refusal" as const,
      protocolVersion: PROTOCOL_VERSION,
      refusal: { refused: "handshake", reason: "protocol version mismatch", permitted: [] },
    };
    expect(HandshakeReply.parse(refusal)).toEqual(refusal);
  });

  test("an unknown reply kind is refused", () => {
    expect(
      HandshakeReply.safeParse({ kind: "goodbye", protocolVersion: PROTOCOL_VERSION }).success,
    ).toBe(false);
  });
});

describe("Subscribe — the wake-up opt-in frame", () => {
  test("a subscribe naming its session parses", () => {
    expect(Subscribe.parse({ kind: "subscribe", session: "s1" })).toEqual({
      kind: "subscribe",
      session: "s1",
    });
  });

  test("a subscribe without a session is refused", () => {
    expect(Subscribe.safeParse({ kind: "subscribe" }).success).toBe(false);
  });
});
