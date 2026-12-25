import type { Renderable } from "@opentui/core";
import type { LiveOp, SessionUsage } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { Lesson } from "./lesson";
import type { Shell } from "./shell";
import type { KeyHint } from "./theme";

// The bare-letter keys of the lesson screen (cli live.ts handles them). They work only after Tab leaves
// the composer, so a letter typed into an answer stays input.
const ASK_KEYS: KeyHint[] = [
  ["q", "quit"],
  ["tab", "type"],
];
const LESSON_KEYS: KeyHint[] = [["r", "just tell me"], ["p", "progress"], ...ASK_KEYS];

// The live screen driver: it applies the daemon's pushed LiveOps to the Lesson and the Shell as they
// arrive. The ops are delivery only; the daemon stays authoritative, and the screen pulls the Track's
// state from the record when it opens.

// The op feed the driver consumes. The CLI implements it over the socket (`next` resolves the next
// pushed op); a test feeds an in-memory queue. `next` resolves to undefined when the stream ends, which
// stops the run loop cleanly.
export interface LiveSource {
  next(): Promise<LiveOp | undefined>;
}

export type LiveDriverHandle = {
  // Resolves once the source ends (next() → undefined) or stop() is called.
  done: Promise<void>;
  // Drop out of the run loop (the renderer left the session). Idempotent.
  stop(): void;
  // The editor of the lesson's open code question, for the host's Tab focus cycle.
  active(): Renderable | undefined;
  // The Socratic lesson the driver paints (the host pulls the first state into it and wires the
  // composer to it).
  lesson: Lesson;
  // Show the keys in the status bar when the screen opens. Its tokens come with each model call.
  showKeys(): void;
};

export class LiveDriver {
  readonly lesson: Lesson;

  constructor(
    private readonly shell: Shell,
    client: DispatchClient,
  ) {
    this.lesson = new Lesson(shell, client);
  }

  apply(op: LiveOp): void {
    switch (op.type) {
      case "track":
        this.shell.clearStream();
        this.lesson.apply(op.state, op.changes);
        break;
      case "text":
        this.shell.clearStream();
        this.lesson.text(op.text);
        break;
      case "notice":
        this.shell.showNotice(op.text, op.level);
        break;
      case "usage":
        this.showUsage(op);
        break;
      case "stream_delta":
        this.shell.appendStream(op.streamId, op.delta);
        break;
      case "stream_reset":
        this.shell.clearStream(op.streamId);
        break;
      case "tool_status":
        this.shell.setThinkingStatus(op.label);
        break;
    }
  }

  active(): Renderable | undefined {
    return this.lesson.codeEditor;
  }

  showKeys(): void {
    this.shell.setKeys(this.lesson.teaching ? LESSON_KEYS : ASK_KEYS);
  }

  // A session that spent nothing yet shows no token cell, never a fabricated "0 tok".
  private showUsage(usage: Usage): void {
    if (usage.totalTokens > 0) this.shell.setStatus(meter(usage));
  }
}

type Usage = Pick<SessionUsage, "totalTokens" | "costUsd">;

// The session's tokens, and its cost only when the adapter priced it: never a fake $0.
function meter({ totalTokens: n, costUsd }: Usage): string {
  const tokens = n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
  return `${tokens} tokens${costUsd !== undefined ? ` · $${costUsd.toFixed(2)}` : ""}`;
}

// Run a driver against a source until the stream ends or stop() is called. Each op is applied as it
// arrives. A source error rejects `done` (loud, never swallowed).
export function driveLive(
  shell: Shell,
  client: DispatchClient,
  source: LiveSource,
): LiveDriverHandle {
  const driver = new LiveDriver(shell, client);
  let stopped = false;
  let resolveDone: () => void = () => {};
  let rejectDone: (e: unknown) => void = () => {};
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  (async () => {
    try {
      while (!stopped) {
        const op = await source.next();
        if (stopped || op === undefined) break;
        driver.apply(op);
      }
      resolveDone();
    } catch (e) {
      rejectDone(e);
    }
  })();
  return {
    done,
    stop: () => {
      stopped = true;
      resolveDone();
    },
    active: () => driver.active(),
    lesson: driver.lesson,
    showKeys: () => driver.showKeys(),
  };
}
