import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_PROVIDER,
  codexAuthPath,
  modelCallFor,
  probeModel,
  SignInRejected,
} from "../src/index";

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

// pi's real Codex adapter over a stored login, with the network replaced: no request leaves the process.
describe("modelCallFor — a rejected ChatGPT sign-in", () => {
  const realFetch = globalThis.fetch;
  const RealWebSocket = globalThis.WebSocket;
  const DAY = 24 * 3600_000;
  let requests: { url: string; authorization: string | null }[];
  let sockets: number;

  beforeEach(() => {
    requests = [];
    sockets = 0;
    globalThis.WebSocket = class {
      constructor() {
        sockets++;
        throw new Error("no WebSocket in this test");
      }
    } as unknown as typeof WebSocket;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.WebSocket = RealWebSocket;
  });

  function network(reply: () => Response): void {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return reply();
    }) as typeof fetch;
  }
  // An access token in the shape pi reads the account id from.
  const token = (id: string) =>
    `h.${btoa(JSON.stringify({ id, "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }))}.s`;
  function storeLogin(access: string, expires: number): void {
    const credential = { type: "oauth", access, refresh: "r", accountId: "acct", expires };
    writeFileSync(codexAuthPath(dir), JSON.stringify({ [CODEX_PROVIDER]: credential }));
  }
  const codex = { auth: "oauth" as const, provider: CODEX_PROVIDER, model: "gpt-6.2-sol" };
  const context = { messages: [{ role: "user" as const, content: "hi", timestamp: 0 }] };
  const rejected = (status: number) => () =>
    Response.json({ error: { message: "Your token has expired." } }, { status });

  test("a 401 before the stored expiry is SignInRejected; the next call reads a new login", async () => {
    storeLogin(token("old"), Date.now() + 8 * DAY);
    network(rejected(401));
    const model = await modelCallFor(codex, dir);
    await expect(model(context)).rejects.toThrow(new SignInRejected("Your token has expired."));
    storeLogin(token("new-login"), Date.now() + 9 * DAY);
    await expect(model(context)).rejects.toBeInstanceOf(SignInRejected);
    expect(sockets).toBe(2);
    expect(await probeModel(codex, dir)).toEqual({
      ok: false,
      detail: "Your token has expired.",
      signInRejected: true,
    });
    expect(requests.slice(0, 2).map((r) => r.authorization)).toEqual([
      `Bearer ${token("old")}`,
      `Bearer ${token("new-login")}`,
    ]);
  });

  test("a rejected refresh of an expired login is SignInRejected, with no model request", async () => {
    storeLogin(token("old"), 0);
    network(rejected(400));
    const model = await modelCallFor(codex, dir);
    await expect(model(context)).rejects.toBeInstanceOf(SignInRejected);
    expect(requests.map((r) => r.url)).toEqual(["https://auth.openai.com/oauth/token"]);
  });

  test("a server error or a network failure is not a rejected sign-in", async () => {
    storeLogin(token("old"), Date.now() + 8 * DAY);
    network(rejected(500));
    const model = await modelCallFor(codex, dir);
    expect(await model(context)).toMatchObject({ stopReason: "error" });
    storeLogin(token("old"), 0);
    network(() => {
      throw new Error("offline");
    });
    expect((await model(context)).errorMessage).toContain("offline");
  });
});
