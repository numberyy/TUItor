import { describe, expect, test } from "bun:test";
import {
  MintMisconceptionParams,
  MintMisconceptionResult,
  PlaceTrackResult,
  TrackHandle,
} from "@tuitor/schemas";

// Stable track identity + misconception minting (adaptive-canvas scope §2 bugs H2/H3/H4). The opaque
// TrackHandle the curriculum routes require, and the mintMisconception request/response.

describe("TrackHandle — opaque non-empty token", () => {
  test("a non-empty string parses (and brands)", () => {
    expect(TrackHandle.safeParse("track:rust-testing").success).toBe(true);
  });
  test("an empty string is refused", () => {
    expect(TrackHandle.safeParse("").success).toBe(false);
  });
});

describe("placeTrack result — carries the stable handle + siblings", () => {
  const base = {
    handle: "track:rust-testing",
    subject: "rust",
    label: "Rust",
    siblings: [
      { concept: "ownership", label: "Ownership", track: "track:rust-basics", mastery: 0.7 },
    ],
  };
  test("the result with a handle parses", () => {
    expect(PlaceTrackResult.safeParse(base).success).toBe(true);
  });
  test("sibling mastery is optional (never-seen Concept)", () => {
    expect(
      PlaceTrackResult.safeParse({
        ...base,
        siblings: [{ concept: "c", label: "C", track: "t" }],
      }).success,
    ).toBe(true);
  });
  test("a mastery out of [0,1] is refused", () => {
    expect(
      PlaceTrackResult.safeParse({
        ...base,
        siblings: [{ concept: "c", label: "C", track: "t", mastery: 1.5 }],
      }).success,
    ).toBe(false);
  });
  test("an empty handle is refused (H2: identity must be stable)", () => {
    expect(PlaceTrackResult.safeParse({ ...base, handle: "" }).success).toBe(false);
  });
});

describe("mintMisconception — request requires the handle, response echoes the tag", () => {
  const params = {
    track: "track:rust-testing",
    label: "moved-value-still-usable",
    description: "thinks a moved value can still be read",
    session: "sess-1",
  };
  test("a mint request parses", () => {
    expect(MintMisconceptionParams.safeParse(params).success).toBe(true);
  });
  test("an empty track handle is refused (no prose track)", () => {
    expect(MintMisconceptionParams.safeParse({ ...params, track: "" }).success).toBe(false);
  });
  test("an empty label is refused", () => {
    expect(MintMisconceptionParams.safeParse({ ...params, label: "" }).success).toBe(false);
  });
  test("an unknown field is refused (strict)", () => {
    expect(MintMisconceptionParams.safeParse({ ...params, severity: 3 }).success).toBe(false);
  });
  test("the result echoes the canonical tag + created flag", () => {
    expect(
      MintMisconceptionResult.safeParse({
        track: "track:rust-testing",
        tag: "moved-value-still-usable",
        created: true,
      }).success,
    ).toBe(true);
  });
  test("created:false marks an idempotent re-mint", () => {
    expect(
      MintMisconceptionResult.safeParse({ track: "t", tag: "x", created: false }).success,
    ).toBe(true);
  });
});
