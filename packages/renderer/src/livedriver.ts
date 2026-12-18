import type { Renderable } from "@opentui/core";
import { type LiveOp, SessionUsage } from "@tuitor/schemas";
import type { DispatchClient } from "./client";
import { Lesson } from "./lesson";
import type { Shell } from "./shell";
import { statusBar } from "./statusbar";

// The keys of the lesson screen (cli live.ts handles them). Bare letters work only after Tab leaves the
// composer, so a letter typed into an answer stays input.
const LESSON_KEYS = "tab → p progress · r just tell me · q quit";
const ASK_KEYS = "tab → q quit";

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
  // Re-read the session's usage and redraw the pinned status bar (keys and tokens).
  refreshStatusBar(): Promise<void>;
};

export class LiveDriver {
  readonly lesson: Lesson;

  constructor(
    private readonly shell: Shell,
    private readonly client: DispatchClient,
  ) {
    this.lesson = new Lesson(shell, client);
  }

  apply(op: LiveOp): void {
    switch (op.type) {
      case "track":
        this.lesson.apply(op.state, op.changes);
        break;
      case "text":
        this.lesson.text(op.text);
        break;
      case "notice":
        this.shell.showNotice(op.text, op.level);
        break;
      case "usage":
        // The thinking line shows the in-flight number; the status bar shows the session's total.
        this.shell.setLiveUsage(op.totalTokens, op.costUsd);
        this.refreshStatusBar().catch((e) =>
          this.shell.showNotice(`The status bar could not be read: ${String(e)}`, "error"),
        );
        break;
    }
  }

  active(): Renderable | undefined {
    return this.lesson.codeEditor;
  }

  // Read the session's cumulative usage and redraw the status bar. A session that spent nothing yet
  // shows no token cell, never a fabricated "0 tok".
  async refreshStatusBar(): Promise<void> {
    const res = (await this.client.call({ method: "sessionUsage", params: {} })).result;
    if (res.outcome === "refusal") throw new Error(`sessionUsage refused: ${res.refusal.reason}`);
    if (res.outcome === "error") throw new Error(`sessionUsage failed: ${res.error.message}`);
    const usage = SessionUsage.parse(res.value);
    const meter =
      usage.totalTokens > 0
        ? {
            totalTokens: usage.totalTokens,
            ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
          }
        : undefined;
    this.shell.setStatusBar(
      statusBar(this.shell.renderer, {
        keys: this.lesson.teaching ? LESSON_KEYS : ASK_KEYS,
        ...(meter ? { usage: meter } : {}),
      }),
    );
  }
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
    refreshStatusBar: () => driver.refreshStatusBar(),
  };
}
