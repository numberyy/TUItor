import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { daemonsForDataDir, reapDaemonsForDataDir } from "../daemon-reap";

// The real program, as a learner runs it: `tuitor …` in a terminal of its own, with its own daemon, its
// own tutor process and a throwaway data dir. Only the network is replaced (network.ts): the test plays
// the ChatGPT server. A test types keys and reads the screen. TUITOR_E2E_CLI runs the journeys on an
// installed package instead: the path of its packages/cli/src/index.ts.

const CLI = process.env.TUITOR_E2E_CLI ?? new URL("../../src/index.ts", import.meta.url).pathname;
const NETWORK = new URL("./network.ts", import.meta.url).pathname;
const WAIT_MS = 20_000;
const DAY_MS = 24 * 3600_000;

// What the tutor's model sends back: a lesson turn, plain text, or an HTTP error. `cached` is how many of
// the 1000 input tokens came from the cache.
export type Reply =
  | { turn: object; cached?: number; streamChunks?: number }
  | { toolCalls: { name: string; arguments: object }[]; cached?: number }
  | { text: string; streamChunks?: number }
  | { status: number; message: string };
export type ModelRequest = { authorization: string | null; body: Record<string, unknown> };

// An access token in the shape that the account id is read from.
export function token(name: string): string {
  const claims = { name, "https://api.openai.com/auth": { chatgpt_account_id: "acct_test" } };
  return `h.${btoa(JSON.stringify(claims))}.s`;
}

function respond(reply: Reply, n: number): Response {
  if ("status" in reply) {
    return Response.json({ error: { message: reply.message } }, { status: reply.status });
  }
  if ("toolCalls" in reply) {
    const usage = {
      input_tokens: 1000,
      input_tokens_details: { cached_tokens: reply.cached ?? 0 },
      output_tokens: 80,
      total_tokens: 1080,
    };
    const events: object[] = [{ type: "response.created", response: { id: `r${n}` } }];
    reply.toolCalls.forEach((tc, idx) => {
      const item = {
        type: "function_call",
        id: `fc_${n}_${idx}`,
        call_id: `call_${n}_${idx}`,
        name: tc.name,
        arguments: JSON.stringify(tc.arguments),
      };
      events.push(
        { type: "response.output_item.added", output_index: idx, item: { ...item, arguments: "" } },
        { type: "response.output_item.done", output_index: idx, item },
      );
    });
    events.push({
      type: "response.completed",
      response: { id: `r${n}`, status: "completed", usage },
    });
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  }
  const argsJson = "turn" in reply ? JSON.stringify(reply.turn) : undefined;
  const item =
    argsJson !== undefined
      ? {
          type: "function_call",
          id: `fc_${n}`,
          call_id: `call_${n}`,
          name: "tutor_turn",
          arguments: argsJson,
        }
      : {
          type: "message",
          id: `msg_${n}`,
          role: "assistant",
          content: [{ type: "output_text", text: (reply as { text: string }).text }],
        };
  const usage = {
    input_tokens: 1000,
    input_tokens_details: { cached_tokens: "turn" in reply ? (reply.cached ?? 0) : 0 },
    output_tokens: 100,
    total_tokens: 1100,
  };
  const events: object[] = [
    { type: "response.created", response: { id: `r${n}` } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: argsJson !== undefined ? { ...item, arguments: "" } : { ...item, content: [] },
    },
  ];
  const chunks = reply.streamChunks ?? 0;
  if (argsJson !== undefined && chunks > 1) {
    const step = Math.max(1, Math.ceil(argsJson.length / chunks));
    for (let i = 0; i < argsJson.length; i += step) {
      events.push({
        type: "response.function_call_arguments.delta",
        item_id: `fc_${n}`,
        output_index: 0,
        delta: argsJson.slice(i, i + step),
      });
    }
  } else if (!("turn" in reply) && chunks > 1) {
    const text = reply.text;
    const step = Math.max(1, Math.ceil(text.length / chunks));
    events.push({
      type: "response.content_part.added",
      item_id: `msg_${n}`,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "" },
    });
    for (let i = 0; i < text.length; i += step) {
      events.push({
        type: "response.output_text.delta",
        item_id: `msg_${n}`,
        output_index: 0,
        content_index: 0,
        delta: text.slice(i, i + step),
      });
    }
  }
  events.push(
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: `r${n}`, status: "completed", usage } },
  );
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export class Learner {
  readonly dir = mkdtempSync(join(tmpdir(), "tuitor-e2e-"));
  // The requests that reached the model, and the replies it still has to give, in order. A promise is a
  // model that thinks until the test lets it answer.
  readonly requests: ModelRequest[] = [];
  readonly replies: (Reply | Promise<Reply>)[] = [];
  // The sign-in server, by path. It accepts a sign-in and a refresh; a test replaces one to play a fault.
  readonly signInServer: Record<string, () => Response> = {
    "/api/accounts/deviceauth/usercode": () =>
      Response.json({ device_auth_id: "d", user_code: "WXYZ-1234", interval: 0 }),
    "/api/accounts/deviceauth/token": () =>
      Response.json({ authorization_code: "c", code_verifier: "v" }),
    "/oauth/token": () =>
      Response.json({ access_token: token("login"), refresh_token: "r2", expires_in: 3600 }),
  };
  private readonly screens: Screen[] = [];
  private readonly server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: (request) => this.network(request),
  });

  private async network(request: Request): Promise<Response> {
    const [, host, ...path] = new URL(request.url).pathname.split("/");
    if (host === "auth.openai.com") {
      const answer = this.signInServer[`/${path.join("/")}`];
      return answer ? answer() : new Response("not found", { status: 500 });
    }
    const raw = new Uint8Array(await request.arrayBuffer());
    const zstd = request.headers.get("content-encoding") === "zstd";
    this.requests.push({
      authorization: request.headers.get("authorization"),
      body: JSON.parse(new TextDecoder().decode(zstd ? Bun.zstdDecompressSync(raw) : raw)),
    });
    const n = this.requests.length;
    // A model that thinks for ever ends when the program closes the connection: else the server could
    // not stop.
    const gone = new Promise<undefined>((done) =>
      request.signal.addEventListener("abort", () => done(undefined)),
    );
    const reply = await Promise.race([this.replies.shift(), gone]);
    if (request.signal.aborted) return new Response(null, { status: 499 });
    if (!reply) return Response.json({ error: { message: "no reply left" } }, { status: 400 });
    return respond(reply, n);
  }

  // A ChatGPT sign-in as `tuitor login` stores it.
  signIn(name = "learner", expires = Date.now() + 8 * DAY_MS): void {
    const credential = {
      type: "oauth",
      access: token(name),
      refresh: "r",
      accountId: "acct_test",
      expires,
    };
    writeFileSync(join(this.dir, "auth.json"), JSON.stringify({ "openai-codex": credential }));
  }

  // The command line and the environment of one command, for a test that needs pipes and no terminal.
  command(args: string[], extra: Record<string, string> = {}) {
    const { ANTHROPIC_API_KEY: _, ...own } = process.env;
    const env: Record<string, string | undefined> = {
      ...own,
      TERM: "xterm-256color",
      TUITOR_DATA_DIR: this.dir,
      TUITOR_E2E_NETWORK: this.server.url.origin,
      BUN_OPTIONS: `--preload ${NETWORK}`,
      // A command lives for seconds: the optimizing compiler and its threads would cost more than they save,
      // and CI has 2 cores.
      BUN_JSC_useDFGJIT: "0",
      BUN_JSC_useConcurrentJIT: "0",
      BUN_JSC_numberOfGCMarkers: "1",
      ...extra,
    };
    return { cmd: [process.execPath, CLI, ...args], env };
  }

  // Start one command of the program in a terminal.
  run(
    args: string[],
    opts: { cols?: number; rows?: number; env?: Record<string, string>; daysLater?: number } = {},
  ): Screen {
    const { cmd, env } = this.command(args, {
      ...opts.env,
      ...(opts.daysLater ? { TUITOR_E2E_DAYS_LATER: String(opts.daysLater) } : {}),
    });
    const screen = new Screen(cmd, { cols: opts.cols ?? 100, rows: opts.rows ?? 36 }, env);
    this.screens.push(screen);
    return screen;
  }

  // Run a command that ends by itself: its exit code and all that it printed.
  async output(
    args: string[],
    opts: { env?: Record<string, string>; daysLater?: number } = {},
  ): Promise<{ code: number; text: string }> {
    const screen = this.run(args, { ...opts, cols: 200, rows: 60 });
    const code = await screen.exitCode();
    return { code, text: screen.text().trim() };
  }

  // The pids of the daemon or the tutor processes of this learner.
  processes(program: "daemon" | "agent"): number[] {
    return daemonsForDataDir(this.dir, `${program}/src/main.ts`);
  }

  async leave(): Promise<void> {
    // A command that is still starting can start a daemon: it ends first.
    await Promise.all(this.screens.map((screen) => screen.kill()));
    await reapDaemonsForDataDir(this.dir);
    await this.server.stop(true);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

// Wait until `ready` gives a value.
export async function until<T>(what: string, ready: () => T | undefined | false): Promise<T> {
  const end = Date.now() + WAIT_MS;
  for (;;) {
    const value = ready();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > end) throw new Error(`waited ${WAIT_MS / 1000} s for: ${what}`);
    await Bun.sleep(20);
  }
}

// The text with no line breaks, so a sentence that the window wraps is one sentence.
const flat = (text: string): string => text.replace(/[\s│┃▌]+/g, " ");

export class Screen {
  private readonly term: Terminal;
  private readonly proc: Bun.Subprocess;
  private readonly tty: Bun.Terminal;
  // All that the program sent to its terminal, as text.
  sent = "";
  private readonly decoder = new TextDecoder();

  constructor(
    cmd: string[],
    size: { cols: number; rows: number },
    env: Record<string, string | undefined>,
  ) {
    this.term = new Terminal({ ...size, allowProposedApi: true });
    this.tty = new Bun.Terminal({
      ...size,
      data: (_, bytes) => {
        this.sent += this.decoder.decode(bytes, { stream: true });
        this.term.write(bytes.slice());
      },
    });
    this.term.onData((reply) => this.tty.write(reply));
    this.proc = Bun.spawn(cmd, { env, terminal: this.tty });
  }

  // The text on the screen now, as the learner sees it.
  text(): string {
    const buffer = this.term.buffer.active;
    return Array.from(
      { length: this.term.rows },
      (_, y) => buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? "",
    ).join("\n");
  }

  // Wait until the screen shows every one of `parts`, also when the window wraps them.
  async shows(...parts: string[]): Promise<string> {
    const missing = () => parts.filter((p) => !flat(this.text()).includes(flat(p)));
    try {
      await until("the screen", () => missing().length === 0);
    } catch {
      throw new Error(`the screen never showed ${JSON.stringify(missing())}:\n${this.text()}`);
    }
    return this.text();
  }

  // Wait until `part` is gone from the screen.
  async hides(part: string): Promise<void> {
    await until(`"${part}" goes away`, () => !flat(this.text()).includes(flat(part)));
  }

  type(keys: string): void {
    this.tty.write(keys);
  }

  // Type an answer and send it.
  say(text: string): void {
    this.type(`${text}\r`);
  }

  // Click on the first place where the screen shows `part`.
  click(part: string): void {
    const rows = this.text().split("\n");
    const y = rows.findIndex((row) => row.includes(part));
    if (y < 0) throw new Error(`nothing to click: "${part}" is not on the screen`);
    const at = `${(rows[y] ?? "").indexOf(part) + 1};${y + 1}`;
    this.type(`\x1b[<0;${at}M\x1b[<0;${at}m`);
  }

  // Leave a lesson or a review: tab out of the composer, then q; the command must end with 0. Call it when
  // the question shows: a new question takes the focus back to the composer, and q is then a letter.
  async quit(): Promise<void> {
    this.type(this.text().includes("esc leave") ? "\x1b" : "\t");
    await this.shows("q quit");
    this.type("q");
    return this.ended(0);
  }

  // The test's terminal is not the controlling terminal of the program, so the signals that a window
  // sends come from here.
  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
    this.tty.resize(cols, rows);
    this.proc.kill("SIGWINCH");
  }

  // The learner closes the window.
  closeWindow(): Promise<void> {
    this.proc.kill("SIGHUP");
    return this.ended(0);
  }

  // Wait until the command ended with `code`. Another code fails the test with what the screen shows,
  // which is where a crash report from Bun is.
  async ended(code: number): Promise<void> {
    const got = await this.exitCode();
    if (got !== code) {
      throw new Error(
        `the command ended with code ${got}, not ${code}. The screen:\n${this.text()}`,
      );
    }
  }

  // Wait until the command ended; its exit code.
  async exitCode(): Promise<number> {
    const code = await this.proc.exited;
    if (!this.tty.closed) this.tty.close();
    await new Promise<void>((done) => this.term.write("", done));
    return code;
  }

  async kill(): Promise<void> {
    this.proc.kill("SIGKILL");
    await this.proc.exited;
    if (!this.tty.closed) this.tty.close();
  }
}

// Questions of a lesson about heaps, for the replies of the model.
export const PLAN = [
  { id: "shape", label: "shape of the tree" },
  { id: "insert", label: "insert a key" },
  { id: "remove", label: "remove the root" },
  { id: "build", label: "build a heap" },
];

// A multiple-choice question; the first option is the right one.
export function choice(concept: string, text: string, extra: object = {}): object {
  return {
    concept,
    targetLevel: 1,
    form: "recall",
    kind: "mcq",
    text,
    options: ["the right one", "a wrong one", "another wrong one"],
    answerIndex: 0,
    modelAnswer: "the right one",
    ...extra,
  };
}
