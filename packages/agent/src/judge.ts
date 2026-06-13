import { readFileSync } from "node:fs";
import {
  type DispatchRequest,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
  HandshakeReply,
  type Hello,
  type JudgeRequest,
  JudgeRequest as JudgeRequestSchema,
  PROTOCOL_VERSION,
} from "@tuitor/schemas";
import { connect, type Socket } from "bun";
import { z } from "zod";
import { AnthropicJudge } from "./anthropic-judge";
import { readJudgeConfig } from "./config";
import { type JudgePort, parseVerdict } from "./judge-port";
import { ScriptedJudge, type ScriptedJudgeOutput } from "./scripted-judge";

// The tuitor-judge process (prerequisites §3; ADR-0017): a separate supervised child, an ordinary
// unprivileged Dispatch client like the agent — but the `judge` caller, and it never sits in the
// render loop or the tutor loop (ADR-0011: side work runs other models, never the main loop). It
// polls judgeNext, calls its model with the FIXED rubric prompt, Zod-validates the JSON verdict (one
// retry on a parse failure, then a synthetic below-confidence defer so review never waits on a model
// or gets a guessed grade), and submits via judgeSubmit. The API key lives here, never in the daemon
// (doc 6's key-in-client posture). A deterministic ScriptedJudge is the zero-token test driver.

type JudgeState = {
  buffer: string;
  waiters: ((value: unknown) => void)[];
  lost?: Error;
};

export type JudgeConn = {
  socket: Socket<JudgeState>;
  call: (
    method: string,
    params: Record<string, unknown>,
    nowMs: number,
  ) => Promise<DispatchResponse>;
  close: () => void;
};

// Connect to tuitord and handshake as the `judge` caller. No Subscribe — the judge polls, it does
// not receive Digests. A missing daemon is a hard connect error (tuitord spawns the judge, never the
// reverse, ADR-0017).
export async function connectJudge(socketPath: string): Promise<JudgeConn> {
  const socket = await connect<JudgeState>({
    unix: socketPath,
    socket: {
      open(s) {
        s.data = { buffer: "", waiters: [] };
      },
      data(s, chunk) {
        s.data.buffer += chunk.toString("utf8");
        let nl = s.data.buffer.indexOf("\n");
        while (nl !== -1) {
          const line = s.data.buffer.slice(0, nl);
          s.data.buffer = s.data.buffer.slice(nl + 1);
          if (line.trim().length > 0) {
            const w = s.data.waiters.shift();
            if (w) w(JSON.parse(line));
          }
          nl = s.data.buffer.indexOf("\n");
        }
      },
      close(s) {
        failJudge(s, new Error("daemon connection lost"));
      },
      error(s) {
        failJudge(s, new Error("daemon connection lost"));
      },
    },
  });

  const nextFrame = (): Promise<unknown> => {
    if (socket.data.lost) return Promise.reject(socket.data.lost);
    return new Promise((resolve) => socket.data.waiters.push(resolve));
  };

  const reply = nextFrame();
  const hello: Hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
  socket.write(`${JSON.stringify(hello)}\n`);
  const parsed = HandshakeReply.parse(await reply);
  if (parsed.kind !== "welcome") {
    socket.end();
    throw new Error(`judge handshake refused: ${parsed.refusal.reason}`);
  }

  let n = 0;
  return {
    socket,
    async call(method, params, nowMs) {
      const request: DispatchRequest = {
        protocolVersion: PROTOCOL_VERSION,
        callId: `judge-${n++}`,
        caller: "judge",
        method,
        params,
        context: { nowMs },
      };
      const frame = nextFrame();
      socket.write(`${JSON.stringify(request)}\n`);
      return DispatchResponseSchema.parse(await frame);
    },
    close() {
      socket.end();
    },
  };
}

function failJudge(socket: Socket<JudgeState>, err: Error): void {
  const st = socket.data;
  if (st.lost) return;
  st.lost = err;
  for (const w of st.waiters.splice(0)) w(Promise.reject(err));
}

// Poll judgeNext once. Returns the next JudgeRequest, or null when the queue holds none. A Refusal or
// error response throws (a malformed judgeNext is a daemon bug the judge should surface, not swallow).
export async function pollNext(conn: JudgeConn, nowMs: number): Promise<JudgeRequest | null> {
  const response = await conn.call("judgeNext", {}, nowMs);
  if (response.result.outcome !== "ok") {
    throw new Error(`judgeNext failed: ${JSON.stringify(response.result)}`);
  }
  if (response.result.value === null) return null;
  return JudgeRequestSchema.parse(response.result.value);
}

// Grade one request through the port, with the one parse retry, and submit the verdict. A model that
// returns malformed JSON twice yields a synthetic below-confidence verdict, which the daemon routes
// to the learner self-grade (never a guessed grade, never a thrown turn). Returns the submit result.
export async function gradeOne(
  conn: JudgeConn,
  port: JudgePort,
  request: JudgeRequest,
  nowMs: number,
): Promise<DispatchResponse> {
  let verdict = parseVerdict(await port.judge(request));
  if (!verdict) verdict = parseVerdict(await port.judge(request)); // one retry on parse failure
  // Two malformed outputs: submit a synthetic below-confidence defer. confidence 0 is below any
  // rubric floor, so the daemon hands the explanation to the learner with the parse-failure note —
  // the load-bearing safety: a judge that cannot produce a valid verdict never invents a grade.
  const toSubmit = verdict ?? {
    verdict: "gaps" as const,
    misconceptions: [],
    confidence: 0,
    rationale: "judge could not produce a valid verdict; deferring to the learner",
  };
  return conn.call("judgeSubmit", { id: request.id, verdict: toSubmit }, nowMs);
}

// Run the judge drain loop until `stop` is signalled. Each pass polls judgeNext; an empty queue
// parks for `idleMs` then polls again (the judge is woken by nothing — it polls, like a worker). A
// non-empty queue is graded and submitted, then the loop immediately polls again to drain a backlog.
export async function runJudgeLoop(
  conn: JudgeConn,
  port: JudgePort,
  clock: () => number,
  stop: { stopped: boolean },
  idleMs = 250,
): Promise<void> {
  while (!stop.stopped) {
    const request = await pollNext(conn, clock());
    if (stop.stopped) return;
    if (!request) {
      await Bun.sleep(idleMs);
      continue;
    }
    await gradeOne(conn, port, request, clock());
  }
}

// Judge process config (env-driven, like the agent): tuitord spawns this child only when a judge is
// configured (a key is present). The scripted adapter (the zero-token test driver) reads its outputs
// from a fixture file; the anthropic adapter reads provider/model/key from the env (readJudgeConfig).
const JudgeConfig = z.object({
  socket: z.string(),
  adapter: z.enum(["scripted", "anthropic"]),
  scriptPath: z.string().optional(),
});
type JudgeConfig = z.infer<typeof JudgeConfig>;

export function readJudgeProcessConfig(env: Record<string, string | undefined>): JudgeConfig {
  return JudgeConfig.parse({
    socket: env.TUITOR_JUDGE_SOCKET,
    adapter: env.TUITOR_JUDGE_ADAPTER ?? "anthropic",
    scriptPath: env.TUITOR_JUDGE_SCRIPT,
  });
}

// The scripted judge fixture validates as data on load (a malformed output array fails loudly here,
// before the judge connects). The outputs are raw, exactly what the loop parses — a valid verdict
// object, a malformed one, or a non-JSON string — so a fixture exercises the parse/retry/defer path.
const ScriptedJudgeFixture = z.array(z.unknown()) satisfies z.ZodType<ScriptedJudgeOutput[]>;

export function loadJudgeScript(path: string): ScriptedJudgeOutput[] {
  return ScriptedJudgeFixture.parse(JSON.parse(readFileSync(path, "utf8")));
}

function buildJudgePort(config: JudgeConfig, env: Record<string, string | undefined>): JudgePort {
  if (config.adapter === "scripted") {
    if (!config.scriptPath) throw new Error("scripted judge requires TUITOR_JUDGE_SCRIPT");
    return new ScriptedJudge(loadJudgeScript(config.scriptPath));
  }
  return new AnthropicJudge(readJudgeConfig(env));
}

// Run the judge process against a live daemon until the loop is stopped (tuitord kills it when the
// session ends). The scripted adapter uses a monotonic injected clock so its runs are deterministic;
// the anthropic adapter calls the model. Both are ordinary `judge`-caller Dispatch clients.
export async function runJudge(env: Record<string, string | undefined>): Promise<void> {
  const config = readJudgeProcessConfig(env);
  const port = buildJudgePort(config, env);
  const conn = await connectJudge(config.socket);
  // The judge grades "now" against the daemon's real FSRS due times, so it passes a real wall clock
  // like any live client (a due card it grades was scheduled in real time). The daemon journals this
  // nowMs; the judge is not part of the agent's byte-stable recording (it is a separate client), so a
  // monotonic counter — which would sit far below the scheduled due times and never reschedule — is
  // wrong here. Determinism for the judge lives in the verdict (ScriptedJudge) + the daemon's replay.
  const clock = () => Date.now();
  const stop = { stopped: false };
  const shutdown = () => {
    stop.stopped = true;
    conn.close();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await runJudgeLoop(conn, port, clock, stop);
}

if (import.meta.main) {
  await runJudge(process.env);
}
