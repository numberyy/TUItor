import type { Database } from "bun:sqlite";
import {
  type DispatchRequest,
  DispatchRequest as DispatchRequestSchema,
  type DispatchResponse,
  DispatchResponse as DispatchResponseSchema,
} from "@tuitor/schemas";

// The Journal (CONTEXT; doc 6 §3, ADR-0010): the flight recorder. Every Dispatch call and
// response is written here as whole envelopes both directions — never stream chunks, whose
// boundaries are nondeterministic and would make verification replay flap. Timing comes
// from the injected clock on the request, never an ambient read. Stored in tuitord's own
// SQLite DB, transactional with the records the call described.
//
// Rotation (small constants, noted): keep the last KEEP_FULL sessions full; older sessions
// are thinned to request-only (the response payload is dropped — replay re-derives it).

const KEEP_FULL = 20;

export type JournalEntry = {
  session: string | null;
  recordedMs: number;
  request: DispatchRequest;
  response: DispatchResponse;
  // Set true only when this row's response was dropped by rotation and `response` is the
  // re-derivable placeholder, not the recorded reply; omitted (undefined) on a full row, so a
  // full entry serializes exactly as before this flag existed. Verification must NOT diff a
  // thinned row against the placeholder — there is nothing recorded to diff against — it only
  // re-drives and asserts the fresh run succeeds (finding).
  thinned?: boolean;
};

export class Journal {
  constructor(private readonly db: Database) {}

  // One row per Dispatch round-trip: full request + response envelopes, caller identity
  // (carried inside the request), and timing from the injected clock.
  append(entry: JournalEntry): void {
    this.db
      .query(
        `INSERT INTO journal (session_id, recorded_ms, caller, method, request, response)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.session,
        entry.recordedMs,
        entry.request.caller,
        entry.request.method,
        JSON.stringify(entry.request),
        JSON.stringify(entry.response),
      );
  }

  // A recorded session in call order: the request stream verification replay re-drives and
  // the response stream it diffs against. Thinned sessions keep requests but drop responses.
  read(session: string): JournalEntry[] {
    return this.db
      .query<
        {
          session_id: string | null;
          recorded_ms: number;
          request: string;
          response: string | null;
        },
        [string]
      >(
        "SELECT session_id, recorded_ms, request, response FROM journal WHERE session_id = ? ORDER BY id",
      )
      .all(session)
      .map((r) => ({
        session: r.session_id,
        recordedMs: r.recorded_ms,
        request: DispatchRequestSchema.parse(JSON.parse(r.request)),
        response:
          r.response === null
            ? thinnedResponse(JSON.parse(r.request) as DispatchRequest)
            : DispatchResponseSchema.parse(JSON.parse(r.response)),
        ...(r.response === null ? { thinned: true } : {}),
      }));
  }

  // Every recorded round-trip in call order, across all sessions. The cross-session flows
  // (warm/cold resume opens a new Session mid-recording) verify against this — a single
  // recording that spans the learn→teach→exit→resume loop, re-driven in id order.
  all(): JournalEntry[] {
    return this.db
      .query<
        {
          session_id: string | null;
          recorded_ms: number;
          request: string;
          response: string | null;
        },
        []
      >("SELECT session_id, recorded_ms, request, response FROM journal ORDER BY id")
      .all()
      .map((r) => ({
        session: r.session_id,
        recordedMs: r.recorded_ms,
        request: DispatchRequestSchema.parse(JSON.parse(r.request)),
        response:
          r.response === null
            ? thinnedResponse(JSON.parse(r.request) as DispatchRequest)
            : DispatchResponseSchema.parse(JSON.parse(r.response)),
        ...(r.response === null ? { thinned: true } : {}),
      }));
  }

  // Every recorded session id, oldest first.
  sessions(): string[] {
    return this.db
      .query<{ session_id: string }, []>(
        "SELECT session_id FROM journal WHERE session_id IS NOT NULL GROUP BY session_id ORDER BY MIN(id)",
      )
      .all()
      .map((r) => r.session_id);
  }

  // Thin every session older than the last KEEP_FULL: drop response payloads, keep requests.
  // Replay re-derives responses, so request-only rows still verify.
  rotate(): void {
    const sessions = this.sessions();
    const stale = sessions.slice(0, Math.max(0, sessions.length - KEEP_FULL));
    for (const s of stale) {
      this.db.query("UPDATE journal SET response = NULL WHERE session_id = ?").run(s);
    }
  }
}

// A placeholder response for a thinned row, so `read` always yields a parseable envelope.
// It is never diffed (verification skips thinned responses); playback shows the request.
function thinnedResponse(request: DispatchRequest): DispatchResponse {
  return {
    protocolVersion: request.protocolVersion,
    callId: request.callId,
    elapsedMs: 0,
    result: { outcome: "ok", value: null },
  };
}
