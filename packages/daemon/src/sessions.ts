import {
  DEFAULT_WARM_WINDOW_MS,
  RECAP_WANT,
  RESUME_VERSION,
  type RestoreMount,
  type ResumePlan,
} from "@tuitor/schemas";
import type { Canvas } from "./canvas";
import type { Conductor } from "./conductor";
import type { Clock, Registrar, Result } from "./registrar";

// Resume coordination (ADR-0013; doc 7 §1): turning "the learner came back to this Track" into
// a warm or cold ResumePlan. It is a read across the Registrar (the latest Session and its idle
// clock), the Canvas (the mount snapshot a warm restore rebuilds from), and the Conductor (the
// cold recap composed from due + recent Items) — the daemon owns the decision, the CLI just
// acts on the plan. The warm window is injected (config-overridable, default ~4h) and the clock
// is the same injected `nowMs` everything else reads (ADR-0010), so the decision replays
// byte-stably: an idle measured to the millisecond against a fake clock.
//
// The boundary is inclusive-warm: an idle of exactly the window is still warm. Past it — or a
// closed prior Session, or no prior Session at all — is cold: a fresh Session seeded from memory
// opening with a recap quiz, never a replay of stale context.

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}
function refuse<T>(reason: string): Result<T> {
  return {
    ok: false,
    refusal: {
      refused: "resumeTrack",
      reason,
      permitted: [{ method: "learnTrack", description: "start the Track with `tuitor learn`" }],
    },
  };
}

export class Sessions {
  constructor(
    private readonly reg: Registrar,
    private readonly canvas: Canvas,
    private readonly conductor: Conductor,
    private readonly clock: Clock,
    private readonly warmWindowMs: number = DEFAULT_WARM_WINDOW_MS,
  ) {}

  // Resolve resume for a Track. Warm: the latest Session is still open and was idle no longer
  // than the window — re-attach it exactly, handing back the Canvas mounts to rebuild. Cold:
  // open `newSession` and compose the recap from due + recent Items. The caller supplies the
  // fresh session id (the CLI mints it), so this stays a pure decision plus the two side effects
  // each mode owns (cold opens the session; warm touches none).
  resume(track: string, newSession: string): Result<ResumePlan> {
    // Resuming a Track that was never started is a clean Refusal steering to `tuitor learn`, not
    // an FK crash from opening a Session against a nonexistent Track.
    if (!this.reg.trackExists(track)) {
      return refuse(`no Track ${track}; nothing to resume`);
    }
    const latest = this.reg.latestSession(track);
    if (!latest) return ok(this.cold(track, newSession, "no_prior_session"));
    if (latest.closed_ms !== null) return ok(this.cold(track, newSession, "session_closed"));
    const idleMs = this.clock() - latest.last_activity_ms;
    if (idleMs > this.warmWindowMs) return ok(this.cold(track, newSession, "window_lapsed"));
    return ok(this.warm(track, latest.id, idleMs));
  }

  private warm(track: string, session: string, idleMs: number): ResumePlan {
    const snap = this.canvas.snapshot(session);
    // Carry each mount's full artifact through to the restore plan so the renderer re-mounts it
    // exactly — name+props for a Prefab, the live patched tree for a Scene (ADR-0013). The
    // in-progress per-Prefab answer state rides the re-mount client-side; the daemon was never
    // told it (v0.1 has no partial-answer Signal), so it is not in the snapshot to carry.
    const restore: RestoreMount[] = snap.ok
      ? snap.value.mounts.map((m) => ({
          handle: m.handle,
          placement: m.placement,
          ...(m.artifact ? { artifactRef: m.artifact } : {}),
          // Carry the Scene's mid-walkthrough step so a warm resume restores position, not just
          // the artifact (v0.2 gate steps). Only a Scene past its base state carries one.
          ...(m.step !== undefined && m.step >= 0 ? { step: m.step } : {}),
        }))
      : [];
    return { version: RESUME_VERSION, mode: "warm", track, session, idleMs, restore };
  }

  private cold(
    track: string,
    newSession: string,
    reason: "window_lapsed" | "session_closed" | "no_prior_session",
  ): ResumePlan {
    this.reg.openSession(newSession, track, false);
    // The recap is scoped to the Track being resumed (CONTEXT: cold resume re-enters a Track),
    // so a multi-Track learner's recap surfaces only this Track's Items.
    const recapItems = this.conductor.recapQueue(RECAP_WANT, track).map((i) => i.id);
    return {
      version: RESUME_VERSION,
      mode: "cold",
      track,
      session: newSession,
      recapItems,
      reason,
    };
  }
}
