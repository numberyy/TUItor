import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { version } from "../../../../package.json";
import { Learner, token } from "./harness";

let learner: Learner;
beforeEach(() => {
  learner = new Learner();
});
afterEach(() => learner.leave(), 15_000);

const NO_SETUP =
  "no tutor provider configured — run `tuitor login` to sign in to ChatGPT/Codex, or set ANTHROPIC_API_KEY. (Or set TUITOR_AGENT_PROVIDER explicitly.)";

test("a new learner tries the commands, and each one says what to do first", async () => {
  expect(await learner.output(["learn", "Binary heaps"])).toEqual({ code: 1, text: NO_SETUP });
  expect(await learner.output(["ask", "why?"])).toEqual({ code: 1, text: NO_SETUP });
  expect(await learner.output(["stop"])).toEqual({
    code: 0,
    text: `No tuitord running for ${learner.dir}.`,
  });

  const help = await learner.output(["--help"]);
  expect(help.code).toBe(0);
  expect([...help.text.matchAll(/^ {2}tuitor (\S+)/gm)].map(([, name]) => name).join(" ")).toBe(
    "learn ask resume review model profile knowledge export forget login logout whoami doctor mcp ping stop --version --help",
  );
  expect(await learner.output(["--version"])).toEqual({ code: 0, text: `tuitor v${version}` });
  expect(await learner.output(["frobnicate"])).toEqual({
    code: 2,
    text: `unknown command "frobnicate"\n${help.text}`,
  });
  for (const [command, usage] of [
    ["learn", 'learn "<topic>" [--file <path>] [--dir <path>] [--diff [rev]] [--mastery]'],
    ["ask", 'ask "<question>"'],
    ["forget", 'forget "<topic>" [--yes]'],
  ] as const) {
    expect(await learner.output([command])).toEqual({ code: 2, text: `usage: tuitor ${usage}` });
  }

  const start = 'run  tuitor learn "<topic>"  to start.';
  expect(await learner.output([])).toEqual({ code: 0, text: `Nothing yet — ${start}` });
  for (const [command, nothing] of [
    ["resume", "Nothing to resume yet"],
    ["model", "Nothing mapped yet"],
    ["review", "Nothing to review yet"],
  ] as const) {
    expect(await learner.output([command])).toEqual({ code: 0, text: `${nothing} — ${start}` });
  }
  expect((await learner.output(["ping"])).text).toMatch(/^tuitord ok \(v\d+\)$/);
  expect(learner.processes("daemon")).toHaveLength(1);
}, 60_000);

test("a learner signs in, reads in doctor why the tutor does not answer, and signs out", async () => {
  const signIn = join(learner.dir, "auth.json");
  const printed: string[] = [];
  const run = async (command: string, env: Record<string, string> = {}) => {
    const result = await learner.output([command], { env });
    printed.push(result.text);
    return result;
  };
  const doctor = async (code: number, parts: string[], env: Record<string, string> = {}) => {
    const report = await run("doctor", env);
    for (const part of parts) expect(report.text).toContain(part);
    expect(report.code).toBe(code);
    if (code !== 0) expect(report.text).not.toContain("good to go");
    return report.text;
  };

  const fresh = await doctor(
    1,
    [
      "truecolor: no (COLORTERM=8bit)",
      `provider: NOT CONFIGURED — ${NO_SETUP}`,
      "Codex credential: none (run `tuitor login`)",
      "ANTHROPIC_API_KEY: unset",
      "prompt cache: no session usage recorded yet",
      "Next step: run `tuitor login`",
    ],
    { COLORTERM: "8bit" },
  );
  expect(fresh).not.toContain("check:");
  expect(await run("whoami")).toEqual({
    code: 0,
    text: "not logged in (openai-codex). Run `tuitor login` to authenticate.",
  });

  learner.signInServer["/oauth/token"] = () =>
    Response.json({ access_token: token("login"), refresh_token: "refresh-me", expires_in: 3600 });
  expect(await run("login")).toEqual({
    code: 0,
    text: [
      "Starting Codex (ChatGPT) login...",
      "",
      "To authorize, open https://auth.openai.com/codex/device in a browser and enter this code:",
      "",
      "    WXYZ-1234",
      "",
      "Waiting for approval...",
      "",
      "Logged in to Codex (account acct_test).",
      `Credential stored at ${signIn}.`,
    ].join("\n"),
  });
  expect(readFileSync(signIn, "utf8")).toContain("refresh-me");
  expect(statSync(signIn).mode & 0o777).toBe(0o600);
  // An editor can put a byte-order mark before the text.
  writeFileSync(signIn, `\uFEFF${readFileSync(signIn, "utf8")}`);
  expect(await run("whoami")).toEqual({
    code: 0,
    text: "logged in: openai-codex (account acct_test)",
  });

  learner.replies.push(
    { status: 400, message: "This model is not supported" },
    { status: 401, message: "Your token has expired" },
  );
  await doctor(1, [
    "The tutor cannot use the model gpt-6.2-sol on openai-codex — This model is not supported.",
    "Set TUITOR_AGENT_MODEL to a model your account can use.",
    "If you set it after the daemon started, run `tuitor stop` first.",
  ]);
  const rejected = await doctor(1, [
    "Your openai-codex sign-in needs attention — Your token has expired.",
    "Run `tuitor login` to sign in again.",
  ]);
  expect(rejected).not.toContain("TUITOR_AGENT_MODEL");
  expect(learner.requests.map((r) => r.authorization)).toEqual(
    Array(2).fill(`Bearer ${token("login")}`),
  );

  learner.signIn("old", Date.now() - 1);
  learner.signInServer["/oauth/token"] = () => new Response("token was used", { status: 400 });
  const refused = await doctor(1, [
    "credential check: FAILED — ",
    "token refresh failed (400): token was used",
    "Run `tuitor login` to sign in again.",
  ]);
  expect(refused).not.toContain("model check");

  expect(await run("logout")).toEqual({ code: 0, text: "Logged out of Codex." });
  expect(readFileSync(signIn, "utf8")).toBe("{}");
  expect(await run("logout")).toEqual({ code: 0, text: "No Codex credential was stored." });
  await doctor(1, ["credential check: FAILED — no Codex credential stored", "Run `tuitor login`"], {
    TUITOR_AGENT_PROVIDER: "openai-codex",
  });
  const key = "sk-ant-the-secret-key";
  await doctor(
    1,
    [
      "provider: anthropic (resolves)",
      "ANTHROPIC_API_KEY: set",
      "The tutor cannot use the model no-such-model on anthropic — anthropic/no-such-model is not in pi's model catalog.",
      "Unset TUITOR_AGENT_MODEL to use the default",
    ],
    { ANTHROPIC_API_KEY: key, TUITOR_AGENT_MODEL: "no-such-model" },
  );
  expect(learner.requests).toHaveLength(2);

  const all = printed.join("\n");
  const tokens = [token("login"), token("old")].map((t) => t.slice(0, 20));
  for (const secret of [...tokens, "refresh-me", key]) expect(all).not.toContain(secret);
}, 60_000);
