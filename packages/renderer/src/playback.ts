import type { JournalEntry, PlaybackStep } from "@tuitor/daemon";

// Playback driver (roadmap 01, step 5): feed a recorded session into the shell so the UI is
// iterated with zero daemon and zero tokens. The daemon's `playback(recorded, speed)`
// computes the schedule — recorded inter-call gaps scaled by a speed multiplier — and this
// driver walks that schedule on an injected timer, emitting each recorded envelope to a
// callback (the host mounts/patches Prefabs from it). No wall-clock reads: the timer is
// injected (opentui's ManualClock in tests, the renderer's clock at runtime), so playback is
// byte-deterministic and honors `speed` exactly (the test surface's fake-clock requirement).

// The slice of a clock the driver needs: schedule a one-shot timer at a relative delay.
// opentui's Clock (and ManualClock) satisfy this; so does a thin wrapper over the renderer.
export interface PlaybackTimer {
  setTimeout(fn: () => void, delayMs: number): unknown;
}

export type PlaybackHandler = (entry: JournalEntry) => void;

export type PlaybackHandle = {
  // Resolves once every step has been emitted. Under a ManualClock the caller advances the
  // clock to make this progress; under a real clock it resolves as the schedule elapses.
  done: Promise<void>;
  // Drop any not-yet-emitted steps (the host left the session).
  stop(): void;
};

// Drive `steps` (from `playback()`) through `timer`, calling `onStep` for each in order.
// Delays are cumulative on the injected timer so two steps 0ms apart still fire in recorded
// order. Pure with respect to the wall clock — determinism comes entirely from the timer.
export function drivePlayback(
  steps: PlaybackStep[],
  timer: PlaybackTimer,
  onStep: PlaybackHandler,
): PlaybackHandle {
  let stopped = false;
  let remaining = steps.length;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((r) => {
    resolveDone = r;
  });
  if (steps.length === 0) {
    resolveDone();
    return { done, stop: () => {} };
  }
  let cumulative = 0;
  for (const step of steps) {
    cumulative += step.delayMs;
    timer.setTimeout(() => {
      if (stopped) return;
      onStep(step.entry);
      remaining -= 1;
      if (remaining === 0) resolveDone();
    }, cumulative);
  }
  return {
    done,
    stop: () => {
      stopped = true;
      resolveDone();
    },
  };
}
