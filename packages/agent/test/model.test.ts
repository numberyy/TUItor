import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelCallFor, probeModel } from "../src/index";

// The model seam (model.ts): a model pi's catalog does not list fails before any network call.

const dir = mkdtempSync(join(tmpdir(), "tuitor-model-"));
const unknown = {
  auth: "apiKey" as const,
  provider: "anthropic",
  model: "no-such-model",
  apiKey: "x",
};

describe("probeModel — doctor's live model check", () => {
  test("a model pi's catalog does not list fails without a network call", async () => {
    expect(await probeModel(unknown, dir)).toEqual({
      ok: false,
      detail: "anthropic/no-such-model is not in pi's model catalog",
    });
  });
});

describe("modelCallFor — the tutor's model", () => {
  test("a model pi's catalog does not list fails at agent start, loud", async () => {
    await expect(modelCallFor(unknown, dir)).rejects.toThrow("not in pi's model catalog");
  });
});
