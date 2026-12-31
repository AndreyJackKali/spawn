import { assert, hash, rows, type SqlLike, parseStoredJson } from "../common";
import { sessionBinding, type CoreSessionBinding } from "../session-fence";
import type { CreatorRun } from "../../../src/api/creatorPipelineSchemas";

type Scope = { owner_id: string; project_id: string };
export type CreatorContinuation = {
  run_id: string;
  room_id: string;
  session: CoreSessionBinding;
  next_at: number;
  // The retry count when this continuation was selected. put() removes the
  // schedule row when a run is saved with no next attempt, so a failure
  // recorded after that save falls back to this count.
  attempts?: number;
};

// A clock read outside the ECMAScript Date range cannot become updated_at.
const MAX_TIME_MS = 8.64e15;

const exists = (sql: SqlLike) =>
  rows(
    sql,
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='creator_run_continuations'",
  ).length > 0;

function parseStoredRunRecord(
  body: string,
  bodyHash: string,
): { run: CreatorRun; continuation_session?: CoreSessionBinding } {
  let parsed: unknown;
  try {
    parsed = parseStoredJson(body);
  } catch {
    assert(false, "CREATOR_RECORD_CORRUPT", 500);
  }
  assert(hash(parsed) === bodyHash, "CREATOR_RECORD_CORRUPT", 500);
  assert(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  const record = parsed as {
    run?: unknown;
    continuation_session?: CoreSessionBinding;
  };
  assert(
    record.run !== null &&
      typeof record.run === "object" &&
      !Array.isArray(record.run) &&
      typeof (record.run as { run_id?: unknown }).run_id === "string" &&
      typeof (record.run as { room_id?: unknown }).room_id === "string" &&
      Array.isArray((record.run as { nodes?: unknown }).nodes),
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  const run = record.run as { revision?: unknown; nodes: unknown[] };
  assert(
    typeof run.revision === "number" &&
      Number.isSafeInteger(run.revision) &&
      run.revision >= 1 &&
      run.nodes.every(
        (node) =>
          node !== null &&
          typeof node === "object" &&
          !Array.isArray(node) &&
          typeof (node as { state?: unknown }).state === "string",
      ),
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  return record as {
    run: CreatorRun;
    continuation_session?: CoreSessionBinding;
  };
}

export function creatorContinuationNextAt(
  sql: SqlLike,
  scope: Scope,
): number | null {
  if (!exists(sql)) return null;
  const found = rows<{ due: number | null }>(
    sql,
    "SELECT MIN(MAX(due_at,lease_until)) AS due FROM creator_run_continuations WHERE owner=? AND project=?",
    scope.owner_id,
    scope.project_id,
  )[0];
  const due = found?.due ?? null;
  assert(
    due === null || (Number.isSafeInteger(due) && due >= 0),
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  return due;
}

export function creatorContinuations(
  sql: SqlLike,
  scope: Scope,
  now: number,
  limit = 8,
): CreatorContinuation[] {
  if (!exists(sql)) return [];
  assert(
    Number.isSafeInteger(now) && now > 0 && now <= MAX_TIME_MS,
    "CREATOR_CONTINUATION_TIME",
    500,
  );
  assert(
    Number.isSafeInteger(limit) && limit > 0 && limit <= 16,
    "CREATOR_CONTINUATION_LIMIT",
    500,
  );
  return rows<{
    body: string;
    body_hash: string;
    due_at: number;
    attempts: number;
    schedule_run_id: string;
    record_room: string;
  }>(
    sql,
    "SELECT r.body,r.body_hash,c.due_at,c.attempts,c.run_id AS schedule_run_id,r.room AS record_room FROM creator_run_continuations c JOIN creator_records r ON r.kind='run' AND r.id=c.run_id AND r.owner=c.owner AND r.project=c.project WHERE c.owner=? AND c.project=? AND c.due_at<=? AND c.lease_until<=? ORDER BY c.due_at,c.run_id LIMIT ?",
    scope.owner_id,
    scope.project_id,
    now,
    now,
    limit,
  ).map((row) => {
    const stored = parseStoredRunRecord(row.body, row.body_hash);
    // The schedule and record rows are keyed by the storage id/room, while
    // the continuation reports the body's ids. A retained body naming a
    // different run or room (written before put() refused that mismatch)
    // would make failure recording look up the body id, find nothing, and
    // leave this schedule row due forever. Fail closed as corruption.
    // Both identity columns are projected by the query above for every
    // row, legacy records included, so a continuation is returned only
    // after both matches are established: a missing, null or different
    // schedule run id or record room is incomplete row identity and is
    // reported as corruption rather than delivered unchecked.
    assert(
      stored.run.run_id === row.schedule_run_id &&
        stored.run.room_id === row.record_room,
      "CREATOR_RECORD_CORRUPT",
      500,
    );
    assert(
      Number.isSafeInteger(row.due_at) &&
        row.due_at >= 0 &&
        Number.isSafeInteger(row.attempts) &&
        row.attempts >= 0,
      "CREATOR_RECORD_CORRUPT",
      500,
    );
    // A stored continuation session that no longer parses is storage corruption,
    // not caller input (matching WorkspaceSessionFence.storedValue).
    let session: CoreSessionBinding;
    try {
      session = sessionBinding(stored.continuation_session);
    } catch {
      assert(false, "CREATOR_RECORD_CORRUPT", 500);
    }
    assert(
      session.scope.owner_id === scope.owner_id &&
        session.scope.project_id === scope.project_id,
      "CREATOR_CONTINUATION_SCOPE",
      500,
    );
    return {
      run_id: stored.run.run_id,
      room_id: stored.run.room_id,
      session,
      next_at: row.due_at,
      attempts: row.attempts,
    };
  });
}

export function recordCreatorContinuationFailure(
  sql: SqlLike,
  scope: Scope,
  original: CreatorContinuation,
  error: unknown,
  now: number,
) {
  assert(
    Number.isSafeInteger(now) && now > 0 && now <= MAX_TIME_MS,
    "CREATOR_CONTINUATION_TIME",
    500,
  );
  const row = rows<{ body: string; body_hash: string }>(
    sql,
    "SELECT body,body_hash FROM creator_records WHERE kind='run' AND id=? AND owner=? AND project=? AND room=?",
    original.run_id,
    scope.owner_id,
    scope.project_id,
    original.room_id,
  )[0];
  if (!row) return;
  const stored = parseStoredRunRecord(row.body, row.body_hash);
  // Same identity binding as the reader: never write back or reschedule a
  // stored body whose run/room ids differ from the row it was read from.
  assert(
    stored.run.run_id === original.run_id &&
      stored.run.room_id === original.room_id,
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  // A terminal run never gets a next attempt: the schema gives a finished
  // run no next_attempt_at, so a failure recorded after the run settled
  // must not resurrect it — even when a node is still marked created or
  // running. The clause below only skips a non-running run when no node is
  // live, so without this a completed/failed/cancelled run with one live
  // node would be rescheduled and re-delivered as due work.
  // Exception: a run whose cancellation is still pending is NOT settled —
  // the cancellation itself is outstanding work, and this handler's backoff
  // is the retry that lets it complete. A transient failure during a pending
  // cancellation must keep the 30-second recovery retry (review 6252580839;
  // the same guard without this exception was closed as #898).
  if (
    (stored.run.state === "completed" ||
      stored.run.state === "failed" ||
      stored.run.state === "cancelled") &&
    !stored.run.cancellation_pending
  ) {
    // A schedule row can still exist for a settled run: the handler before
    // this guard rescheduled it. Returning without a change would leave that
    // row due at the same time forever, so the run would be delivered again
    // after every failure. Remove it.
    sql.exec(
      "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
      original.run_id,
      scope.owner_id,
      scope.project_id,
    );
    return;
  }
    if (hash(stored.continuation_session ?? null) !== hash(original.session))
      return;
    // A manual or already-held run is never retried by this handler
    // (only a pending cancellation is outstanding work). A delayed failure
    // cannot clear a recorded authority/review/unknown-outcome hold or
    // finish decision; an explicit continuation decision must do that.
    // Remove any stale schedule for this run without changing its body,
    // as for a settled run. Keep the same-session fence above.
    const automationState = stored.run.automation?.state;
    if (
      (stored.run.progression !== "automatic" ||
        automationState === "waiting_browser" ||
        automationState === "blocked_authority" ||
        automationState === "blocked_review" ||
        automationState === "outcome_unknown" ||
        automationState === "finished") &&
      !stored.run.cancellation_pending
    ) {
      sql.exec(
        "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
        original.run_id,
        scope.owner_id,
        scope.project_id,
      );
      return;
    }
    if (
    (stored.run.state !== "running" &&
      !stored.run.cancellation_pending &&
      !stored.run.nodes.some(
        (node) =>
          node.state === "outcome_unknown" ||
          node.state === "running" ||
          node.state === "created",
      ))
  )
    return;
  const failure = (
    error !== null && typeof error === "object" ? error : {}
  ) as {
    code?: unknown;
    status?: unknown;
    retryable?: unknown;
  };
  const code =
    typeof failure.code === "string"
      ? failure.code
      : "CREATOR_CONTINUATION_PENDING";
  const authority =
    [
      "UNAUTHENTICATED",
      "SESSION_REVOKED",
      "SESSION_EXPIRED",
      "SESSION_NOT_ACTIVE",
    ].includes(code) &&
    failure.retryable !== true &&
    (failure.status === undefined ||
      failure.status === 401 ||
      failure.status === 403);
  const review = [
    "CREATOR_REVIEW_CHANGED",
    "CREATOR_RECIPE_UNAVAILABLE",
    "CHARACTER_AUTHORITY_PROFILE_STALE",
    "CREATOR_DIRECTOR_REQUIRED",
    "CHARACTER_AUTHORITY_INPUT_NOT_ACCEPTED",
    // An immutable affiliate review cannot be repaired by another alarm.
    "AFFILIATE_CAMPAIGN_NOT_REVIEWED",
    "AFFILIATE_CAMPAIGN_STALE",
    "AFFILIATE_OFFER_EXPIRED",
    "AFFILIATE_REVIEW_INVALID",
    "AFFILIATE_CREATIVE_IMMUTABLE",
    "AFFILIATE_CHILD_MISMATCH",
    "AFFILIATE_OPENROUTER_REQUIRED",
  ].includes(code);
  const rawAttempts =
    rows<{ attempts: unknown }>(
      sql,
      "SELECT attempts FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
      original.run_id,
      scope.owner_id,
      scope.project_id,
    )[0]?.attempts ??
    original.attempts ??
    0;
  assert(
    typeof rawAttempts === "number" &&
      Number.isSafeInteger(rawAttempts) &&
      rawAttempts >= 0,
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  const attempts = rawAttempts + 1;
  const next =
    authority ||
    review ||
    stored.run.nodes.some((node) => node.state === "outcome_unknown")
      ? null
      : // Saturate at the last representable time: creatorContinuations
        // refuses a clock past MAX_TIME_MS, so a due time beyond it could
        // never become due and the retry would be stranded forever.
        Math.min(
          MAX_TIME_MS,
          now + Math.min(300_000, 30_000 * 2 ** Math.min(attempts - 1, 4)),
        );
  stored.run.automation = {
    state: authority
      ? "blocked_authority"
      : review
        ? "blocked_review"
        : stored.run.nodes.some((node) => node.state === "outcome_unknown")
          ? "outcome_unknown"
          : "ready",
    next_attempt_at: next,
  };
  assert(
    stored.run.revision < Number.MAX_SAFE_INTEGER,
    "CREATOR_RECORD_CORRUPT",
    500,
  );
  stored.run.revision++;
  stored.run.updated_at = new Date(now).toISOString();
  sql.exec(
    "UPDATE creator_records SET body=?,body_hash=? WHERE kind='run' AND id=? AND owner=? AND project=? AND room=? AND body_hash=?",
    JSON.stringify(stored),
    hash(stored),
    original.run_id,
    scope.owner_id,
    scope.project_id,
    original.room_id,
    row.body_hash,
  );
  if (next === null)
    sql.exec(
      "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
      original.run_id,
      scope.owner_id,
      scope.project_id,
    );
  else
    // The run body now says "ready" at next_attempt_at, so the schedule row
    // must exist even if put() removed it during the attempt.
    sql.exec(
      "INSERT INTO creator_run_continuations(run_id,owner,project,due_at,lease_until,attempts) VALUES(?,?,?,?,0,?) ON CONFLICT(run_id) DO UPDATE SET due_at=excluded.due_at,lease_until=0,attempts=excluded.attempts WHERE creator_run_continuations.owner=excluded.owner AND creator_run_continuations.project=excluded.project",
      original.run_id,
      scope.owner_id,
      scope.project_id,
      next,
      attempts,
    );
}
