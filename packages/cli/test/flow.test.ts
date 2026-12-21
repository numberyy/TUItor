import { describe, expect, test } from "bun:test";
import { nearDuplicateTrack, normalizeTopic, slugTrack, titleTrack } from "../src/flow";

// The rules that turn a topic into a Track id and a title, and find a near match among the Tracks.

describe("slugTrack", () => {
  test("the same topic (any casing/spacing) maps to the same Track id", () => {
    expect(slugTrack("Rust Ownership")).toBe("track:rust-ownership");
    expect(slugTrack("  rust   ownership  ")).toBe("track:rust-ownership");
    expect(slugTrack("Rust Ownership")).toBe(slugTrack("rust ownership"));
  });

  test("a topic with no alphanumerics falls back to untitled, never an empty id", () => {
    expect(slugTrack("!!!")).toBe("track:untitled");
  });

  // G5: the id is the Track's stable identity — it must be the TOPIC, not the request prose around it.
  test("a request-verb framing slugs to the topic, not the imperative prose", () => {
    expect(slugTrack("teach me binary search")).toBe("track:binary-search");
    expect(slugTrack("teach me about quicksort")).toBe("track:quicksort");
    expect(slugTrack("explain how recursion works")).toBe("track:recursion-works");
    expect(slugTrack("what is a monad")).toBe("track:monad");
    // The bare topic is unchanged — the create-or-reopen contract still maps "Rust Ownership" and a
    // "teach me rust ownership" request to the same Track.
    expect(slugTrack("teach me rust ownership")).toBe(slugTrack("Rust Ownership"));
  });

  test("a run-on topic is bounded, so a sentence never becomes the id", () => {
    const slug = slugTrack(
      "the complete history of the roman empire from founding to fall and beyond",
    );
    expect(slug.slice("track:".length).split("-").length).toBeLessThanOrEqual(8);
  });

  // Track hygiene (live dogfood): visual verbs are request framing, not topic —
  // "ANIMATE A SPINNING BEYBLADE" and "spinning beyblade" must be the SAME Track.
  test("visual request verbs strip to the same identity", () => {
    expect(slugTrack("ANIMATE A SPINNING BEYBLADE")).toBe(slugTrack("spinning beyblade"));
    expect(slugTrack("draw the tcp handshake")).toBe(slugTrack("tcp handshake"));
  });
});

describe("titleTrack derives a clean display title, mechanically", () => {
  test("a shouted raw prompt with request framing becomes a clean topic-cased title", () => {
    expect(titleTrack("ANIMATE A SPINNING BEYBLADE")).toBe("Spinning beyblade");
    expect(titleTrack("teach me binary search")).toBe("Binary search");
    expect(titleTrack("what is a monad")).toBe("Monad");
  });

  test("an already-clean title is preserved (casing and acronyms intact, first letter capped)", () => {
    expect(titleTrack("Rust Ownership")).toBe("Rust Ownership");
    expect(titleTrack("the TCP handshake")).toBe("The TCP handshake");
    expect(titleTrack("newton's laws")).toBe("Newton's laws");
  });

  test("degenerate prose falls back to Untitled, and run-ons never end on a dangling stopword", () => {
    expect(titleTrack("!!!")).toBe("Untitled");
    expect(
      titleTrack("the complete history of the roman empire from founding to fall").endsWith("from"),
    ).toBe(false);
  });
});

describe("nearDuplicateTrack steers to an existing Track, mechanically", () => {
  const existing = [
    { id: "track:big-o-of-binary-search", topic: "big-O of binary search" },
    { id: "track:binary-search", topic: "teach me binary search" },
    { id: "track:rust", topic: "Rust" },
  ];

  test("a normalized-equal topic (different clothes) is an exact match and beats a substring", () => {
    // "TEACH ME BINARY SEARCH!" normalizes to "binary search" — equal to the second entry even
    // though the FIRST entry would match on substring; exact wins regardless of list order.
    const m = nearDuplicateTrack("TEACH ME BINARY SEARCH!", existing);
    expect(m?.id).toBe("track:binary-search");
  });

  test("a word-boundary refinement matches when the shorter side has at least two words", () => {
    // "binary search visually" contains the existing "binary search" (2 words) at a word boundary.
    const m = nearDuplicateTrack("explain binary search visually", [
      { id: "track:binary-search", topic: "binary search" },
    ]);
    expect(m?.id).toBe("track:binary-search");
  });

  test("a one-word overlap never swallows a focused Track (rust vs rust ownership)", () => {
    expect(
      nearDuplicateTrack("rust ownership", [{ id: "track:rust", topic: "Rust" }]),
    ).toBeUndefined();
  });

  test("a SUBJECT-MATTER extra word blocks the steer (binary search trees is not binary search)", () => {
    // The adversarial-review case for the plain-substring rule: "trees" is subject matter, not a
    // presentation modifier — folding BST into the binary-search Track would corrupt the knowledge
    // model. A false steer is worse than a duplicate Track.
    expect(
      nearDuplicateTrack("binary search trees", [
        { id: "track:binary-search", topic: "binary search" },
      ]),
    ).toBeUndefined();
  });

  test("multiple presentation-modifier extras still steer (the owner's real variants)", () => {
    const m = nearDuplicateTrack("binary search explained visually via animations", [
      { id: "track:binary-search", topic: "binary search" },
    ]);
    expect(m?.id).toBe("track:binary-search");
  });

  test("an unrelated topic matches nothing", () => {
    expect(nearDuplicateTrack("linear algebra", existing)).toBeUndefined();
  });

  test("normalizeTopic is the shared comparison key (framing, casing, punctuation all collapse)", () => {
    expect(normalizeTopic("ANIMATE A SPINNING BEYBLADE!")).toBe(
      normalizeTopic("spinning beyblade"),
    );
  });
});
