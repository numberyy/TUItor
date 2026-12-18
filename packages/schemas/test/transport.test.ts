import { describe, expect, test } from "bun:test";
import {
  HandshakeReply,
  Hello,
  LiveOp,
  LivePush,
  PROTOCOL_VERSION,
  Subscribe,
  SubscribeLive,
  Welcome,
} from "@tuitor/schemas";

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

describe("SubscribeLive — the live-screen opt-in frame", () => {
  test("a subscribe_live naming its session parses", () => {
    expect(SubscribeLive.parse({ kind: "subscribe_live", session: "s1" })).toEqual({
      kind: "subscribe_live",
      session: "s1",
    });
  });

  test("a subscribe_live without a session is refused", () => {
    expect(SubscribeLive.safeParse({ kind: "subscribe_live" }).success).toBe(false);
  });

  test("the Digest subscribe frame is not a live subscribe (closed kind)", () => {
    expect(SubscribeLive.safeParse({ kind: "subscribe", session: "s1" }).success).toBe(false);
  });
});

describe("LiveOp — one push to the live screen, discriminated on type", () => {
  test("a tutor text op and a notice round-trip", () => {
    expect(LiveOp.parse({ type: "text", text: "Binary search…" })).toEqual({
      type: "text",
      text: "Binary search…",
    });
    const notice: LiveOp = { type: "notice", level: "error", text: "run tuitor doctor" };
    expect(LiveOp.parse(notice)).toEqual(notice);
  });

  test("a usage op round-trips with and without a priced cost", () => {
    expect(LiveOp.parse({ type: "usage", totalTokens: 2100 })).toEqual({
      type: "usage",
      totalTokens: 2100,
    });
    expect(LiveOp.parse({ type: "usage", totalTokens: 3400, costUsd: 0.05 })).toEqual({
      type: "usage",
      totalTokens: 3400,
      costUsd: 0.05,
    });
  });

  test("an unknown op type is refused (closed union)", () => {
    expect(LiveOp.safeParse({ type: "mount", handle: "h1" }).success).toBe(false);
  });
});

describe("LivePush — one live op pushed to a subscriber", () => {
  test("a live frame wraps a LiveOp and demultiplexes by kind", () => {
    const frame: LivePush = { kind: "live", op: { type: "text", text: "hi" } };
    expect(LivePush.parse(frame)).toEqual(frame);
  });

  test("the Digest push frame is not a live push (closed kind)", () => {
    expect(LivePush.safeParse({ kind: "digest", op: { type: "text", text: "hi" } }).success).toBe(
      false,
    );
  });
});
