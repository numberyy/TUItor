import { describe, expect, test } from "bun:test";
import {
  CanvasOp,
  CanvasUpdate,
  HandshakeReply,
  Hello,
  PROTOCOL_VERSION,
  Subscribe,
  SubscribeCanvas,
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

describe("SubscribeCanvas — the canvas-push opt-in frame", () => {
  test("a subscribe_canvas naming its session parses", () => {
    expect(SubscribeCanvas.parse({ kind: "subscribe_canvas", session: "s1" })).toEqual({
      kind: "subscribe_canvas",
      session: "s1",
    });
  });

  test("a subscribe_canvas without a session is refused", () => {
    expect(SubscribeCanvas.safeParse({ kind: "subscribe_canvas" }).success).toBe(false);
  });

  test("the Digest subscribe frame is not a canvas subscribe (closed kind)", () => {
    expect(SubscribeCanvas.safeParse({ kind: "subscribe", session: "s1" }).success).toBe(false);
  });
});

describe("CanvasOp — one Canvas mutation, discriminated on type", () => {
  test("a mount op carries the re-mountable artifact and placement", () => {
    const op = {
      type: "mount" as const,
      handle: "h1",
      artifact: { kind: "prefab" as const, name: "markdown", props: { text: "hi" } },
      placement: "flow" as const,
    };
    expect(CanvasOp.parse(op)).toEqual(op);
  });

  // F-STEP: the mount op carries an optional `step` so a late-attach/warm-resume snapshot re-mounts a
  // walked Scene at its authoritative fold, not its base. Additive — the field stays optional, so the
  // bare mount op above still parses unchanged.
  test("a mount op may carry the Scene's folded step (F-STEP)", () => {
    const op = {
      type: "mount" as const,
      handle: "sc",
      artifact: {
        kind: "scene" as const,
        scene: { version: 1 as const, root: { type: "text" as const, id: "t", spans: [] } },
      },
      placement: "flow" as const,
      step: 2,
    };
    const parsed = CanvasOp.parse(op);
    expect(parsed.type === "mount" && parsed.step).toBe(2);
    // The base-state floor (-1) is allowed; below it is refused, same as the step op.
    expect(CanvasOp.safeParse({ ...op, step: -1 }).success).toBe(true);
    expect(CanvasOp.safeParse({ ...op, step: -2 }).success).toBe(false);
  });

  test("a patch op carries the scene JSON-Patch", () => {
    const op = {
      type: "patch" as const,
      handle: "h1",
      patch: [{ op: "replace" as const, path: "/root/id", value: "x" }],
    };
    expect(CanvasOp.parse(op)).toEqual(op);
  });

  test("an unmount op names only its handle", () => {
    expect(CanvasOp.parse({ type: "unmount", handle: "h1" })).toEqual({
      type: "unmount",
      handle: "h1",
    });
  });

  test("a step op carries the folded step (-1 = base state)", () => {
    expect(CanvasOp.parse({ type: "step", handle: "h1", step: -1 })).toEqual({
      type: "step",
      handle: "h1",
      step: -1,
    });
    const stepOp = CanvasOp.parse({ type: "step", handle: "h1", step: 3 });
    expect(stepOp.type === "step" && stepOp.step).toBe(3);
  });

  test("a step below the base-state floor is refused", () => {
    expect(CanvasOp.safeParse({ type: "step", handle: "h1", step: -2 }).success).toBe(false);
  });

  test("a mount op with a malformed artifact is refused", () => {
    expect(
      CanvasOp.safeParse({
        type: "mount",
        handle: "h1",
        artifact: { kind: "bogus" },
        placement: "flow",
      }).success,
    ).toBe(false);
  });

  test("a mount op with an unknown placement is refused", () => {
    expect(
      CanvasOp.safeParse({
        type: "mount",
        handle: "h1",
        artifact: { kind: "prefab", name: "markdown", props: {} },
        placement: "sideways",
      }).success,
    ).toBe(false);
  });

  test("a patch op missing its handle is refused", () => {
    expect(CanvasOp.safeParse({ type: "patch", patch: [] }).success).toBe(false);
  });

  test("an unknown op type is refused (closed union)", () => {
    expect(CanvasOp.safeParse({ type: "resize", handle: "h1" }).success).toBe(false);
  });
});

describe("CanvasOp — transient progress-chrome ops (progress-UX §4)", () => {
  test("a tool start/end op round-trips and mutates a row by id", () => {
    const start = {
      type: "tool" as const,
      phase: "start" as const,
      id: "t1",
      name: "search_memory",
    };
    expect(CanvasOp.parse(start)).toEqual(start);
    const end = {
      type: "tool" as const,
      phase: "end" as const,
      id: "t1",
      name: "search_memory",
      summary: "binary-search",
      ok: true,
      ms: 0.4,
    };
    expect(CanvasOp.parse(end)).toEqual(end);
  });

  test("a tool op with an unknown phase is refused (closed enum)", () => {
    expect(CanvasOp.safeParse({ type: "tool", phase: "middle", id: "t1", name: "x" }).success).toBe(
      false,
    );
  });

  test("a streaming prose tail op round-trips", () => {
    expect(CanvasOp.parse({ type: "text", text: "Binary search doesn't scan…" })).toEqual({
      type: "text",
      text: "Binary search doesn't scan…",
    });
  });

  test("a live usage op round-trips with and without a priced cost", () => {
    expect(CanvasOp.parse({ type: "usage", totalTokens: 2100 })).toEqual({
      type: "usage",
      totalTokens: 2100,
    });
    expect(CanvasOp.parse({ type: "usage", totalTokens: 3400, costUsd: 0.05 })).toEqual({
      type: "usage",
      totalTokens: 3400,
      costUsd: 0.05,
    });
  });

  // The transient ops are additive; the closed union still rejects an unknown type.
  test("an unknown type beside the transient ops is still refused", () => {
    expect(CanvasOp.safeParse({ type: "spinner", text: "…" }).success).toBe(false);
  });
});

describe("CanvasUpdate — one Canvas mutation pushed to a subscriber", () => {
  test("a canvas_update wraps a CanvasOp and demultiplexes by kind", () => {
    const frame = {
      kind: "canvas_update" as const,
      op: { type: "unmount" as const, handle: "h1" },
    };
    expect(CanvasUpdate.parse(frame)).toEqual(frame);
  });

  test("a canvas_update with a malformed op is refused", () => {
    expect(
      CanvasUpdate.safeParse({ kind: "canvas_update", op: { type: "resize", handle: "h1" } })
        .success,
    ).toBe(false);
  });

  test("the Digest push frame is not a canvas update (closed kind)", () => {
    expect(
      CanvasUpdate.safeParse({ kind: "digest", op: { type: "unmount", handle: "h1" } }).success,
    ).toBe(false);
  });
});
