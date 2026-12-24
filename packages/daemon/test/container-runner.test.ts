import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DispatchResponse, FrameBuffer, PROTOCOL_VERSION, TrackState } from "@tuitor/schemas";
import {
  type ContainerSpawn,
  type ContainerSpawnAsync,
  Dispatch,
  extractSentinel,
  imageFor,
  isPodmanEnabled,
  openDb,
  podmanArgs,
  probePodman,
  runContainer,
  runnableLanguagesFor,
  sentinelFor,
  testSourceFor,
} from "../src/index";
import { startServer } from "../src/server";
import { PLAN, req } from "./helpers";

function hasLocalPythonImage(): boolean {
  try {
    const res = Bun.spawnSync(["podman", "image", "exists", "docker.io/library/python:3.12-slim"], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: 3_000,
    });
    return res.exitCode === 0;
  } catch {
    return false;
  }
}

// Lightweight Unix-socket client for testing concurrent connections against `startServer`.
async function connectClient(socketPath: string): Promise<{
  call: (frame: unknown) => Promise<DispatchResponse>;
  close: () => void;
}> {
  const frames = new FrameBuffer();
  const waiters: ((line: string) => void)[] = [];
  const backlog: string[] = [];
  let opened!: () => void;
  const openP = new Promise<void>((r) => {
    opened = r;
  });
  const sock = await Bun.connect({
    unix: socketPath,
    socket: {
      open() {
        opened();
      },
      data(_s, chunk) {
        for (const line of frames.push(chunk)) {
          const w = waiters.shift();
          if (w) w(line);
          else backlog.push(line);
        }
      },
    },
  });
  await openP;
  const nextLine = () => {
    const line = backlog.shift();
    return line !== undefined ? Promise.resolve(line) : new Promise<string>((r) => waiters.push(r));
  };
  sock.write(`${JSON.stringify({ kind: "hello", protocolVersion: PROTOCOL_VERSION })}\n`);
  const welcome = JSON.parse(await nextLine()) as { kind: string };
  expect(welcome.kind).toBe("welcome");
  return {
    async call(frame: unknown) {
      sock.write(`${JSON.stringify(frame)}\n`);
      return JSON.parse(await nextLine()) as DispatchResponse;
    },
    close() {
      sock.end();
    },
  };
}

function pyCodeQuestion(concept = "halving") {
  return {
    concept,
    targetLevel: 2,
    form: "apply" as const,
    kind: "code" as const,
    text: "Write dbl(x): return 2 * x.",
    code: {
      language: "python" as const,
      starter: "def dbl(x):\n    return x\n",
      tests: ["dbl(3) == 6", "dbl(0) == 0"],
    },
    modelAnswer: "def dbl(x):\n    return x * 2\n",
  };
}

describe("container-runner flags, sentinels, and infraError classification", () => {
  test("isPodmanEnabled is false by default and true via env or --allow-exec", () => {
    expect(isPodmanEnabled({})).toBe(false);
    expect(runnableLanguagesFor({})).toEqual(["js", "ts"]);
    expect(isPodmanEnabled({ TUITOR_CODE_RUNNER: "podman" })).toBe(true);
    expect(runnableLanguagesFor({ TUITOR_CODE_RUNNER: "podman" })).toEqual([
      "js",
      "ts",
      "python",
      "c",
      "rust",
    ]);
    expect(isPodmanEnabled({}, true)).toBe(true);
  });

  test("podmanArgs enforces strict rootless isolation and hard container timeout", () => {
    const args = podmanArgs("python", "python:3.12-slim", 42, true, {
      containerName: "tuitor-test-1",
      timeoutMs: 10_000,
    });
    expect(args).toContain("--rm");
    expect(args).toContain("-i");
    expect(args).toContain("--name");
    expect(args).toContain("tuitor-test-1");
    expect(args).toContain("--pull=never");
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
    expect(args).toContain("/tmp:rw,nosuid,size=64m");
    expect(args).toContain("--memory=256m");
    expect(args).toContain("--cpus=1");
    expect(args).toContain("--pids-limit=64");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges");
    expect(args).toContain("--timeout=10");
    expect(args).toContain("--stop-timeout=1");
    expect(args).toContain("TUITOR_SEED=42");
  });

  test("imageFor honors per-language and global overrides", () => {
    expect(imageFor("python", {})).toBe("python:3.12-slim");
    expect(imageFor("python", { TUITOR_RUNNER_IMAGE: "custom:1" })).toBe("custom:1");
    expect(
      imageFor("python", {
        TUITOR_RUNNER_IMAGE: "custom:1",
        TUITOR_RUNNER_IMAGE_PYTHON: "my-py:3.12",
      }),
    ).toBe("my-py:3.12");
  });

  test("test harnesses evaluate tests before emitting a fresh-line sentinel", () => {
    const sentinel = sentinelFor(12345);
    const py = testSourceFor(
      "def f(x): print('hi', end=''); return x",
      ["f(1) == 1"],
      "python",
      sentinel,
    );
    expect(py).toContain("sys.stdout.flush()");
    expect(py).toContain("sys.__stdout__.write('\\n' + __sentinel");

    // C evaluates every test into `__p[i]` BEFORE printing the sentinel line, so printf() inside
    // learner code can never land in the middle of the JSON array.
    const c = testSourceFor(
      'int f(int x) { printf("dbg"); return x; }',
      ["f(1) == 1", "f(2) == 2"],
      "c",
      sentinel,
    );
    const evalIdx = c.indexOf("__p[1] =");
    const sentinelIdx = c.indexOf(sentinel);
    expect(evalIdx).toBeGreaterThan(-1);
    expect(sentinelIdx).toBeGreaterThan(evalIdx);

    const rust = testSourceFor(
      'fn f(x: i32) -> i32 { print!("hi"); x }',
      ["f(1) == 1"],
      "rust",
      sentinel,
    );
    expect(rust).toContain("std::io::stdout().flush()");
    expect(rust).toContain(sentinel);
  });

  test("extractSentinel handles stdout without trailing newline cleanly", () => {
    const sentinel = sentinelFor(99);
    const ex = extractSentinel(`hi\n${sentinel}{"p":[true,true],"e":[null,null]}\n`, sentinel);
    expect(ex.output).toBe("hi");
    expect(ex.value).toBe('{"p":[true,true],"e":[null,null]}');

    // Even if a fallback has no leading newline before the sentinel, extraction still recovers JSON.
    const inline = extractSentinel(`hi${sentinel}{"p":[true]}`, sentinel);
    expect(inline.output).toBe("hi");
    expect(inline.value).toBe('{"p":[true]}');
  });

  test("disabled runner, spawn error, missing local image, and podman exit 125 all set infraError=true", () => {
    const disabled = runContainer({
      source: "print(1)",
      language: "python",
      seed: 1,
      env: {},
    });
    expect(disabled.ok).toBe(false);
    expect(disabled.infraError).toBe(true);

    const spawnErr: ContainerSpawn = () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      spawnError: "ENOENT",
    });
    const noPodman = runContainer({
      source: "print(1)",
      language: "python",
      seed: 1,
      allowExec: true,
      spawn: spawnErr,
    });
    expect(noPodman.ok).toBe(false);
    expect(noPodman.infraError).toBe(true);

    const missingImg: ContainerSpawn = () => ({
      exitCode: 125,
      stdout: "",
      stderr: "Error: python:3.12-slim: image not known",
    });
    const noImg = runContainer({
      source: "print(1)",
      language: "python",
      seed: 1,
      allowExec: true,
      spawn: missingImg,
    });
    expect(noImg.ok).toBe(false);
    expect(noImg.infraError).toBe(true);
    expect(noImg.error).toContain("podman pull python:3.12-slim");

    // Normal Python syntax error is a learner code fault (infraError is falsy).
    const syntaxErr: ContainerSpawn = () => ({
      exitCode: 1,
      stdout: "",
      stderr: "SyntaxError: invalid syntax",
    });
    const badCode = runContainer({
      source: "def (",
      language: "python",
      seed: 1,
      allowExec: true,
      spawn: syntaxErr,
    });
    expect(badCode.ok).toBe(false);
    expect(badCode.infraError).toBeUndefined();
  });

  test("podman --timeout exit code (255 after elapsed limit) reports timeout error cleanly", () => {
    const timedOutPodman: ContainerSpawn = () => ({
      exitCode: 255,
      stdout: "",
      stderr: "",
      elapsedMs: 2_050,
    });
    const res = runContainer({
      source: "while True: pass",
      language: "python",
      seed: 1,
      allowExec: true,
      timeoutMs: 2_000,
      spawn: timedOutPodman,
    });
    expect(res.ok).toBe(false);
    expect(res.infraError).toBeUndefined();
    expect(res.error).toContain("2s container limit");
  });

  test("probePodman reports disabled cleanly and checks podman --version when enabled", () => {
    expect(probePodman({})).toMatchObject({ enabled: false, ok: true });
    const fakeOk: ContainerSpawn = () => ({
      exitCode: 0,
      stdout: "podman version 5.8.11\n",
      stderr: "",
    });
    expect(probePodman({ TUITOR_CODE_RUNNER: "podman" }, fakeOk)).toMatchObject({
      enabled: true,
      ok: true,
    });
  });
});

describe("Dispatch refusal on infraError — right answers are never graded wrong", () => {
  function seedPythonQuestion(opts: {
    allowExecOnLearn?: boolean;
    spawn: ContainerSpawn;
    env?: Record<string, string | undefined>;
  }) {
    const db = openDb(":memory:");
    const d = new Dispatch(db, {
      env: opts.env ?? {},
      containerSpawn: opts.spawn,
    });
    const S = "s1";
    const call = (
      m: string,
      p: unknown,
      t: number,
      id: string,
      caller: "agent" | "renderer" = "agent",
      sess = S,
    ) => d.handle(req(m, p, t, id, sess, caller));
    call(
      "learnTrack",
      {
        track: "track:py",
        topic: "Python",
        session: S,
        ...(opts.allowExecOnLearn ? { allowExec: true } : {}),
      },
      1000,
      "1",
      "renderer",
    );
    const turn = call("tutorTurn", { turn: 1, plan: PLAN, question: pyCodeQuestion() }, 1010, "2");
    return { db, d, S, call, turn };
  }

  test("answering a Python question when runner is disabled or image is missing returns Refusal, NOT wrong", () => {
    // First create the Python code question in a session with working runner.
    let failNextWithMissingImage = false;
    const spawn: ContainerSpawn = (_cmd, stdin) => {
      if (failNextWithMissingImage) {
        return { exitCode: 125, stdout: "", stderr: "Error: python:3.12-slim: image not known" };
      }
      // Distinguish modelAnswer (`x * 2`) vs starter (`return x`).
      const sentinelMatch = stdin.match(/__TUITOR_TESTS_[a-z0-9]+__:/);
      const sentinel = sentinelMatch?.[0] ?? "__TUITOR_TESTS__:";
      const passes = stdin.includes("return x * 2");
      return {
        exitCode: 0,
        stdout: `hi\n${sentinel}${JSON.stringify({ p: [passes, passes], e: [null, null] })}\n`,
        stderr: "",
      };
    };

    const { d, call, turn } = seedPythonQuestion({ allowExecOnLearn: true, spawn });
    expect(turn.result.outcome).toBe("ok");

    // 1. Open a NEW session WITHOUT `--allow-exec` (runner disabled) and submit the right answer:
    //    MUST be REFUSED, leaving the open question untouched and never graded "wrong"!
    const sNoExec = "s-no-exec";
    call("openSession", { id: sNoExec, track: "track:py" }, 1020, "3", "renderer", sNoExec);
    const refusedDisabled = call(
      "answer",
      { kind: "code", code: "def dbl(x):\n    return x * 2\n", turn: 1 },
      1030,
      "4",
      "renderer",
      sNoExec,
    );
    expect(refusedDisabled.result.outcome).toBe("refusal");
    if (refusedDisabled.result.outcome === "refusal") {
      expect(refusedDisabled.result.refusal.reason).toContain("disabled");
    }

    // 2. With `--allow-exec` enabled, simulate missing local image -> MUST ALSO be REFUSED!
    failNextWithMissingImage = true;
    const refusedMissing = call(
      "answer",
      { kind: "code", code: "def dbl(x):\n    return x * 2\n", turn: 1 },
      1040,
      "5",
      "renderer",
    );
    expect(refusedMissing.result.outcome).toBe("refusal");
    if (refusedMissing.result.outcome === "refusal") {
      expect(refusedMissing.result.refusal.reason).toContain("podman pull");
    }

    // Open question is STILL open (never marked wrong)!
    const stBefore = TrackState.parse(
      (call("trackState", {}, 1045, "6").result as { outcome: "ok"; value: unknown }).value,
    );
    expect(stBefore.exchanges[0]?.verdict).toBeUndefined();

    // 3. Once image is available, submitting the right answer (even with printed output) grades "correct"!
    failNextWithMissingImage = false;
    const accepted = call(
      "answer",
      { kind: "code", code: "def dbl(x):\n    print('hi', end='')\n    return x * 2\n", turn: 1 },
      1050,
      "7",
      "renderer",
    );
    expect(accepted.result.outcome).toBe("ok");
    if (accepted.result.outcome === "ok") {
      expect((accepted.result.value as { verdict?: string }).verdict).toBe("correct");
    }

    // 4. Review that due card later WITHOUT `--allow-exec` -> MUST return Refusal, NOT grade wrong!
    const due = d.handle(req("dueCards", {}, 999_999_999_999, "8"));
    expect(due.result.outcome).toBe("ok");
    if (due.result.outcome !== "ok") throw new Error("expected ok");
    const cards = (due.result.value as { track: string; card: number }[]) ?? [];
    expect(cards.length).toBe(1);
    const firstCard = cards[0];
    expect(firstCard).toBeDefined();
    const reviewRefused = call(
      "reviewCard",
      {
        track: "track:py",
        card: firstCard?.card,
        reply: { kind: "code", code: "def dbl(x):\n    return x * 2\n" },
      },
      999_999_999_999,
      "9",
      "renderer",
      sNoExec,
    );
    expect(reviewRefused.result.outcome).toBe("refusal");
  });
});

describe("Non-blocking async server execution", () => {
  test("a slow container run on Session A never blocks Session B on the daemon socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tuitor-srv-async-"));
    const socketPath = join(dir, "tuitord.sock");
    const slowSpawnAsync: ContainerSpawnAsync = async () => {
      await new Promise((r) => setTimeout(r, 350));
      return { exitCode: 0, stdout: "done\n", stderr: "", elapsedMs: 350 };
    };
    const db = openDb(":memory:");
    const dispatch = new Dispatch(db, {
      env: { TUITOR_CODE_RUNNER: "podman" },
      containerSpawnAsync: slowSpawnAsync,
    });
    const server = startServer(dispatch, socketPath, dir);
    try {
      const clientA = await connectClient(socketPath);
      const clientB = await connectClient(socketPath);
      try {
        // Start slow Python container run on client A.
        const slowPromise = clientA.call(
          req(
            "runCode",
            { source: "print('hi')", language: "python" },
            1000,
            "a1",
            undefined,
            "renderer",
          ),
        );
        // Wait 30ms so client A is definitely mid-container, then query `tracks` on client B.
        await new Promise((r) => setTimeout(r, 30));
        const t0 = Date.now();
        const bRes = await clientB.call(req("tracks", {}, 1001, "b1", undefined, "renderer"));
        const bElapsed = Date.now() - t0;
        expect(bRes.result.outcome).toBe("ok");
        // Must respond well before client A's 350ms container completes!
        expect(bElapsed).toBeLessThan(150);

        const aRes = await slowPromise;
        expect(aRes.result.outcome).toBe("ok");
      } finally {
        clientA.close();
        clientB.close();
      }
    } finally {
      await server.stop();
      dispatch.disposeSandbox();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("LIVE rootless Podman verification (runs when python:3.12-slim is locally pulled)", () => {
  test.if(hasLocalPythonImage())(
    "print('hi', end='') grades correct, infinite loop stops at timeout with 0 leaked containers, and concurrent session stays responsive",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "tuitor-podman-live-"));
      const socketPath = join(dir, "tuitord.sock");
      const db = openDb(":memory:");
      const dispatch = new Dispatch(db, {
        env: {
          TUITOR_CODE_RUNNER: "podman",
          TUITOR_RUNNER_IMAGE_PYTHON: "docker.io/library/python:3.12-slim",
        },
        containerTimeoutMs: 2_000,
      });
      const server = startServer(dispatch, socketPath, dir);
      try {
        const clientA = await connectClient(socketPath);
        const clientB = await connectClient(socketPath);
        try {
          // 1. Open a lesson and create a real Python code question.
          const open = await clientA.call(
            req(
              "learnTrack",
              { track: "track:livepy", topic: "Python live", session: "s-live", allowExec: true },
              1000,
              "l1",
              "s-live",
              "renderer",
            ),
          );
          expect(open.result.outcome).toBe("ok");

          const turn = await clientA.call(
            req(
              "tutorTurn",
              { turn: 1, plan: PLAN, question: pyCodeQuestion() },
              1010,
              "l2",
              "s-live",
              "agent",
            ),
          );
          expect(turn.result.outcome).toBe("ok");

          // 2. Submit a right Python answer that prints WITHOUT a trailing newline (`print("hi", end="")`).
          const ans = await clientA.call(
            req(
              "answer",
              {
                kind: "code",
                code: "def dbl(x):\n    print('hi', end='')\n    return x * 2\n",
                turn: 1,
              },
              1020,
              "l3",
              "s-live",
              "renderer",
            ),
          );
          expect(ans.result.outcome).toBe("ok");
          if (ans.result.outcome === "ok") {
            expect((ans.result.value as { verdict?: string }).verdict).toBe("correct");
          }

          // 3. Fire an ACTUAL infinite loop (`while True: pass`) on client A while concurrently
          //    querying `tracks` on client B. Client B MUST answer immediately (<200ms) and
          //    client A MUST stop cleanly at the 2s container limit with 0 leaked containers!
          const tLoopStart = Date.now();
          const loopP = clientA.call(
            req(
              "runCode",
              { source: "while True:\n    pass\n", language: "python" },
              1030,
              "l4",
              "s-live",
              "renderer",
            ),
          );
          await new Promise((r) => setTimeout(r, 400));
          const tB0 = Date.now();
          const bRes = await clientB.call(req("tracks", {}, 1031, "b-live", undefined, "renderer"));
          const bMs = Date.now() - tB0;
          expect(bRes.result.outcome).toBe("ok");
          expect(bMs).toBeLessThan(200);

          const loopRes = await loopP;
          const loopMs = Date.now() - tLoopStart;
          expect(loopRes.result.outcome).toBe("ok");
          if (loopRes.result.outcome === "ok") {
            const r = loopRes.result.value as { ok: boolean; error?: string };
            expect(r.ok).toBe(false);
            expect(r.error).toContain("2s container limit");
          }
          expect(loopMs).toBeLessThan(6_000);

          // Verify zero leaked `tuitor-run-*` containers remain in rootless Podman!
          const ps = Bun.spawnSync(
            ["podman", "ps", "-a", "--filter", "name=tuitor-run-", "--format", "{{.Names}}"],
            { stdout: "pipe", stderr: "pipe" },
          );
          expect(ps.stdout.toString("utf8").trim()).toBe("");
        } finally {
          clientA.close();
          clientB.close();
        }
      } finally {
        await server.stop();
        dispatch.disposeSandbox();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
