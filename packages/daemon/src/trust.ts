import type { Database } from "bun:sqlite";
import {
  type DispatchRequest,
  type Item,
  type MountArtifact,
  PROTOCOL_VERSION,
  type Provenance,
  type Refusal,
  type RestrictionCause,
  type TrustedSource,
} from "@tuitor/schemas";
import type { ComponentLibrary } from "./component-library";
import type { Journal } from "./journal";
import type { Registrar, Result } from "./registrar";

// The Trust module (ADR-0027; realizes audit P2-E / candidate E). The single home for everything
// that decides whether a session is Trusted or Restricted and how that verdict propagates. Before
// this module the same one invariant — "an untrusted source restricts the session; a Restricted
// session runs no unreviewed generated code" — was smeared across dispatch.ts (provenance helpers,
// ~14 inline per-route memory-out closures, the restricted-origin filter, the apply loop, the mount
// gate), the Registrar, and the Conductor. ADR-0027 reframes the old "taint" vocabulary as a
// Trust/Restricted model WITHOUT weakening the mechanism: the enforcement points and propagation are
// preserved byte-for-behaviour, only consolidated and renamed.
//
// What it owns:
//   - PROVENANCE RESOLUTION: pull the birth-session provenance off returned records, or look it up
//     by Item/Concept id through the Registrar.
//   - PER-ROUTE MEMORY-OUT DECLARATION: the `RestrictionDecl` a route attaches to declare which
//     text-bearing records it surfaces, so propagation needs zero caller cooperation at call time.
//   - THE RESTRICTED-ORIGIN FILTER: from a list of provenance, which carry an untrusted origin.
//   - restrictSession APPLY: the sticky-with-cause transaction that flips the flag and journals why.
//   - THE MOUNT-GATE RESTRICTION CHECK: in a Restricted session, a fresh generated component mounts
//     only if blessed/installed (reviewed source substituted) or approved-for-this-session.
//
// Deleting this file breaks propagation in exactly ONE place: dispatch's handle() calls
// `trust.propagate(...)` once, and the mount route calls `trust.mayMountRestricted(...)` once.

// Why a session became Restricted, with the origin values kept (they name the cause, not the
// verdict). Re-exported from the schema so callers reference one source.
export type { RestrictionCause };

// Provenance of the Items a response literally carries (the response IS the Item(s), e.g.
// itemState/dueReviews). Text-bearing records expose their birth provenance directly.
export const provenanceOfItems = (value: unknown): Provenance[] =>
  Array.isArray(value)
    ? value.map((i) => (i as Item).provenance)
    : value
      ? [(value as Item).provenance]
      : [];

// Provenance of Items named by id, looked up through the Registrar. The Conductor and the resume
// recap return ids (or counts), not full Items, but the session has loaded the text those ids name;
// this resolves their birth provenance so restriction propagates. Unknown ids resolve to nothing.
export const provenanceOfIds = (reg: Registrar, ids: string[]): Provenance[] =>
  ids.map((id) => reg.provenanceOf(id)).filter((p): p is Provenance => p !== undefined);

// Provenance of Concepts named by id (placeTrack returns sibling Concept LABELS into the agent
// context). Concept labels are text-bearing learner memory, so loading them propagates restriction
// by id exactly like provenanceOfIds does for Items — an untrusted-origin sibling label restricts
// the placing session (ADR-0027).
export const provenanceOfConceptIds = (reg: Registrar, ids: string[]): Provenance[] =>
  ids.map((id) => reg.provenanceOfConcept(id)).filter((p): p is Provenance => p !== undefined);

// The collaborators a route's memory-out extractor reaches when resolving provenance by id (the
// Registrar for Items/Concepts, the Conductor for armed review/recap queues and deferred rows).
export type RestrictionCtx = {
  reg: Registrar;
  conductor: {
    queueProvenance: (s: string) => Provenance[];
    deferredProvenance: (s: string) => Provenance[];
  };
};

// A route's per-route memory-out declaration (ADR-0027). A read that returns text-bearing records
// declares HOW its provenance is found, in one typed place, so Dispatch propagates restriction with
// no per-call cooperation. Two flavors, mirroring the two response shapes:
//   `records(value)` — the response IS the Items; pull provenance straight off them.
//   `consumed(ctx, value, session)` — the response carries only ids or a count, but the session
//     consumed text-bearing Items the Registrar/Conductor loaded; look the provenance up by id.
// `subject(value)` redirects the restriction SUBJECT when it is not the request's context session
// (a cold resume opens a fresh Session inside the handler — the recap's restriction lands on THAT
// new Session, not the sessionless request).
export type RestrictionDecl = {
  records?: (value: unknown) => Provenance[];
  consumed?: (ctx: RestrictionCtx, value: unknown, session: string) => Provenance[];
  subject?: (value: unknown) => string | null;
};

// The restricted-origin filter: from a list of provenance, the distinct birth-session ids that carry
// an untrusted origin. Numbers carry no provenance; only text-bearing records expose one, and only an
// untrusted-origin one restricts. Empty → nothing to propagate.
export const restrictingOrigins = (provenance: Provenance[]): string[] => {
  const restricting = provenance.filter((pr) => pr?.tainted);
  return [...new Set(restricting.map((pr) => pr.sessionId))];
};

// The outcome of the mount-gate restriction check. `mount` is the artifact to actually mount (the
// STORED reviewed source substituted for a blessed/installed component, or the exact approved source
// for a session-approved one — never the agent's unreviewed artifact). A refusal carries the
// review-to-unlock alternative.
export type MountVerdict =
  | { ok: true; artifact: MountArtifact }
  | { ok: false; refusal: Result<never> };

// The Trust module instance: owns the apply path (it needs the Journal + DB + clock), the
// restriction checks, AND the persisted always-trust table (ADR-0027 slice 3). Dispatch constructs
// one and routes every restriction decision through it.
//
// `onRestricted` is the visibility hook (ADR-0027 slice 3): fired EXACTLY ONCE per session, on the
// first transition Trusted→Restricted, so the daemon can push the plain-English in-frame notice
// (restrictionNotice). It rides the same staged-push mechanism as every other transient — Dispatch
// injects a closure that stages the notice into pendingPushes so it flushes only after the
// restriction commits (a rolled-back apply pushes nothing). An idempotent re-restriction never fires
// it (applyRestriction early-returns once the flag is set), so the learner sees the notice once.
export class Trust {
  constructor(
    private readonly db: Database,
    private readonly reg: Registrar,
    private readonly journal: Journal,
    private readonly now: () => number,
    private readonly onRestricted: (session: string, cause: RestrictionCause) => void = () => {},
  ) {}

  // Is this session Restricted? Reads the sticky flag the Registrar owns.
  isRestricted(session: string): boolean {
    return this.reg.sessionRestricted(session);
  }

  // PERSISTED ALWAYS-TRUST (ADR-0027 slice 3), per-source-path. The learner's standing decision to
  // vouch for an outside source so the NEXT session ingesting it opens Trusted. Default stays
  // RESTRICTED: a path absent from the table is untrusted. Only the renderer caller reaches these
  // through Dispatch (route-gated, a human act) — a malicious file can never mark itself trusted.

  // Mark a source path always-trusted. Idempotent (PRIMARY KEY upsert): re-vouching refreshes the
  // stamp, never errors.
  trustSource(path: string): void {
    this.db
      .query("INSERT OR REPLACE INTO trusted_sources (path, trusted_ms) VALUES (?, ?)")
      .run(path, this.now());
  }

  // Is this source path on the always-trust list? Honored at ingest to skip restriction.
  isSourceTrusted(path: string): boolean {
    return (
      this.db
        .query<{ path: string }, [string]>("SELECT path FROM trusted_sources WHERE path = ?")
        .get(path) !== null
    );
  }

  // Every always-trusted source, newest first — drives `tuitor trust --list`.
  listTrustedSources(): TrustedSource[] {
    return this.db
      .query<{ path: string; trusted_ms: number }, []>(
        "SELECT path, trusted_ms FROM trusted_sources ORDER BY trusted_ms DESC",
      )
      .all()
      .map((r) => ({ path: r.path, trustedMs: r.trusted_ms }));
  }

  // Forget an always-trusted source (`tuitor trust --forget <path>`). Returns whether a row was
  // removed, so the CLI can tell the learner "removed" vs "wasn't on the list". The learner owns this
  // list (local-first) — a plain DELETE, no tombstone.
  forgetTrustedSource(path: string): boolean {
    const before = this.isSourceTrusted(path);
    this.db.query("DELETE FROM trusted_sources WHERE path = ?").run(path);
    return before;
  }

  // Sticky-with-provenance core: set the flag if unset, and journal the cause exactly once.
  // Re-restricting is a no-op that preserves the original cause (idempotent).
  //
  // Atomicity (ADR-0027: restriction is sticky, journaled with its cause): the flag write and the
  // cause-journal commit or roll back together. A session must never end up Restricted with no
  // journaled cause — applyRestriction is idempotent (early-returns once set), so a lost cause could
  // never be backfilled, and the review UI would show a Restricted session it cannot explain. The
  // pair rides one transaction; when applyRestriction runs inside handle()'s outer transaction (the
  // memory-out propagation path) it nests as a savepoint, so the whole call still commits or rolls
  // back as one unit. Takes the originating request so the journaled row inherits its caller/context.
  applyRestriction(req: DispatchRequest, session: string, cause: RestrictionCause): void {
    if (this.reg.sessionRestricted(session)) return;
    const restrictReq: DispatchRequest = {
      protocolVersion: PROTOCOL_VERSION,
      callId: `${req.callId}:restrict`,
      caller: req.caller,
      method: "restrictSession",
      params: { session, cause },
      context: req.context,
    };
    this.db.transaction(() => {
      // Pass the cause's source path so the Registrar retains it (first-restriction only) for the
      // review pane's "approve & always trust this source" (ADR-0027 slice 4). Undefined for a
      // paste/memory_out cause — no single path to vouch for.
      this.reg.restrictSession(session, cause.sourcePath);
      this.journal.append({
        session,
        recordedMs: req.context.nowMs,
        request: restrictReq,
        response: {
          protocolVersion: PROTOCOL_VERSION,
          callId: restrictReq.callId,
          elapsedMs: 0,
          result: { outcome: "ok", value: { restricted: true, cause } },
        },
      });
    })();
    // First transition only (the early-return above guarantees this runs once per session): surface
    // the plain-English RESTRICTED notice in-frame (ADR-0027 slice 3). The injected closure STAGES the
    // notice; Dispatch flushes it post-commit like every other transient push. When applyRestriction
    // runs inside handle()'s outer transaction (the memory-out path), the inner db.transaction above
    // nests as a savepoint, so by the time onRestricted stages, the flag write is in the savepoint and
    // the staged notice still flushes only if the outer call commits.
    this.onRestricted(session, cause);
  }

  // Memory-out restriction propagation (ADR-0027): a read that surfaced an untrusted-origin record
  // restricts the reading session before the result is handed back, with zero caller cooperation.
  // Combines provenance resolution (the route's declaration), the restricted-origin filter, and the
  // apply into ONE call — so the whole invariant lives here, not scattered across the router. The
  // SUBJECT is the session the records were loaded into (the route may redirect it). A `null` subject
  // (a sessionless warm resume) propagates nothing.
  propagate(
    req: DispatchRequest,
    decl: RestrictionDecl | undefined,
    ctx: RestrictionCtx,
    value: unknown,
    session: string | null,
  ): void {
    if (!decl) return;
    const subject = decl.subject ? decl.subject(value) : session;
    if (!subject) return;
    const provenance = [
      ...(decl.records ? decl.records(value) : []),
      ...(decl.consumed ? decl.consumed(ctx, value, subject) : []),
    ];
    const origins = restrictingOrigins(provenance);
    if (origins.length === 0) return;
    this.applyRestriction(req, subject, {
      origin: "memory_out",
      detail: `${req.method} loaded ${origins.length} untrusted-source record(s)`,
      records: origins,
    });
  }

  // The mount-gate restriction check (ADR-0019/0027). In a Restricted session a generated component
  // mounts only if it is blessed/installed (reviewed at bless — the STORED reviewed source is
  // substituted, never the agent's artifact, so unreviewed code can never mount under a reviewed
  // name@version), or approved AND the renderer's review-to-unlock cleared it for THIS session (the
  // in-memory approval envelope, ADR-0019 dec 3: approve every component every time). A fresh
  // quarantined component with neither is Refused with the review-to-unlock alternative, and the
  // source is pushed to the live renderer so the HUMAN can review it (the agent has no approve tool).
  // The caller has already established the session is Restricted and the artifact is a generated
  // component; this owns only the trust decision over it.
  mayMountRestricted(
    session: string,
    artifact: Extract<MountArtifact, { kind: "generated_component" }>,
    deps: {
      library: ComponentLibrary;
      approvals: (session: string) => Map<string, string>;
      pushReviewComponent: (
        session: string,
        name: string,
        version: string,
        source: string,
        trustPath: string | null,
      ) => void;
      refuse: (refused: string, reason: string, permitted?: Refusal["permitted"]) => Result<never>;
    },
    // Why this mount needs the review decision: "restricted-session" is the classic gate (the SESSION
    // is Restricted); "tainted-origin" is the same decision reached from a Trusted session mounting a
    // stored component whose birth session was Restricted (ADR-0020 provenance — the COMPONENT is the
    // untrusted party). The decision logic is identical (blessed/installed pass on the reviewed source,
    // everything else needs this-session review); only the refusal's honesty differs.
    cause: "restricted-session" | "tainted-origin" = "restricted-session",
  ): MountVerdict {
    const id = `${artifact.name}@${artifact.version}`;
    const rung = deps.library.rungOf(id);
    if (rung === "blessed" || rung === "installed") {
      // A blessed/installed rung GUARANTEES a stored row (rungOf read it). A missing row here is a
      // corruption, not a learner outcome — throw a loud internal error rather than let the agent's
      // source pass through (a silent C2 bypass).
      const stored = deps.library.get(id);
      if (!stored) {
        throw new Error(
          `blessed/installed component ${id} has no stored row — cannot substitute the reviewed source`,
        );
      }
      // The stored manifest rides along with the reviewed source: the renderer's mount seam requires
      // source AND manifest (livedriver), so a name-only blessed mount that substituted only the
      // source would still floor — the reviewed row is substituted whole (adversarial-review finding).
      return {
        ok: true,
        artifact: { ...artifact, source: stored.source, manifest: stored.manifest },
      };
    }
    // Not blessed/installed: the only path is the session's in-memory review-to-unlock envelope
    // (quarantined→approved, session-scoped — ADR-0019 dec 3, never a persisted rung change). The
    // envelope records the EXACT source the user reviewed; the mount hard-rejects if the agent's
    // artifact source differs (C2) — an approval unlocks the reviewed source, not the identity.
    const approvedSource = deps.approvals(session).get(id);
    if (approvedSource === undefined) {
      // Surface the review-to-unlock pane to the LEARNER (P1-6): the agent gets this Refusal but has
      // no approveComponent tool, so push the source to the live renderer where the human reviews it
      // (y/N → approveComponent). Transient, dropped if no live sink — a headless caller just gets the
      // Refusal. The mount artifact's own source is the exact text the user reviews and approves (C2).
      // The session's restriction source path (if an ingest set one) rides along so the pane can offer
      // "approve & always trust this source" (ADR-0027 slice 4); NULL → the pane offers only the
      // session-scoped approve (a paste/memory_out restriction has no single path to vouch for).
      deps.pushReviewComponent(
        session,
        artifact.name,
        artifact.version,
        artifact.source ?? "",
        this.reg.restrictionSourcePath(session),
      );
      return {
        ok: false,
        refusal: deps.refuse(
          "mount",
          cause === "tainted-origin"
            ? `component ${id} was authored in a Restricted session (tainted origin, ADR-0020); a Trusted session runs no unreviewed code from an untrusted birth — it requires user review before mount, or a bless (tuitor bless) to make the review durable`
            : "this is a Restricted session, which runs no unreviewed code (ADR-0019); this Generated Component is not blessed or approved-for-this-source and requires user review before mount",
          [
            {
              method: "approveComponent",
              description: "the user reviews the source to unlock it for this session",
            },
            { method: "mount", description: "mount a Scene or blessed component instead" },
          ],
        ),
      };
    }
    if ((artifact.source ?? "") !== approvedSource) {
      return {
        ok: false,
        refusal: deps.refuse(
          "mount",
          `the mount source for ${id} differs from the source the user reviewed and approved; unreviewed code may not mount under an approved identity (ADR-0019)`,
          [
            {
              method: "approveComponent",
              description: "the user re-reviews the changed source to unlock it",
            },
          ],
        ),
      };
    }
    // Source matches the reviewed one — mount exactly what was approved (defence: not the agent's
    // current artifact, which may carry an undetected difference normalized away above).
    return { ok: true, artifact: { ...artifact, source: approvedSource } };
  }
}
