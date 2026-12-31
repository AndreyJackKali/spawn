import { assert, bytes, DomainError, hash, hasVisibleLabel, rows, type SqlLike } from "../common";
import { assertNoDuplicateObjectKeys } from "./creator-media-capacity";

export const CREATOR_RETENTION = Object.freeze({
  activeRuns: 100,
  activeReviews: 100,
  activeProposals: 50,
  archiveBytes: 128 * 1024 * 1024,
  historyPage: 25,
  historyPageMax: 50,
} as const);

const hasVisibleContent = hasVisibleLabel;

type Scope = { owner_id: string; project_id: string };
type RecordRow = { body: string; body_hash: string };

function serializeRecord(
  value: unknown,
  rejectNonFiniteNextAttempt: boolean,
): { body: string; snapshot: Record<string, unknown>; bodyHash: string } {
  let body: string | undefined;
  try {
    body = JSON.stringify(
      value,
      rejectNonFiniteNextAttempt
        ? (key, item) => {
            if (
              key === "next_attempt_at" &&
              typeof item === "number" &&
              !Number.isFinite(item)
            ) {
              throw new DomainError("CREATOR_RECORD_INVALID", 422);
            }
            return item;
          }
        : undefined,
    );
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("CREATOR_RECORD_INVALID", 422);
  }
  assert(typeof body === "string", "CREATOR_RECORD_INVALID", 422);
  // A body past the canonical-JSON budget in common.ts (2_097_152) can
  // never be hashed; reject it typed instead of letting hash() leak a
  // raw TypeError, and before paying for the parse.
  assert(body.length <= 2_097_152, "CREATOR_RECORD_INVALID", 422);
  const snapshot = JSON.parse(body) as unknown;
  assert(
    snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot),
    "CREATOR_RECORD_INVALID",
    422,
  );
  let bodyHash: string;
  try {
    bodyHash = hash(snapshot);
  } catch (error) {
    // Canonical escaping can overflow the budget even under the body cap.
    if (error instanceof TypeError)
      throw new DomainError("CREATOR_RECORD_INVALID", 422);
    throw error;
  }
  return {
    body,
    snapshot: snapshot as Record<string, unknown>,
    bodyHash,
  };
}

function validateRunRecord(
  snapshot: Record<string, unknown>,
  id: string,
  room: string,
  // The scheduling asserts below are fresh-write admission for put().
  // archive() moves a retained body and deletes its continuation row, so it
  // checks shape only and a legacy settled body stays archivable verbatim.
  freshWrite = true,
): { pipeline_id: string; automation?: { next_attempt_at?: number | null } } {
  const candidate = snapshot.run;
  assert(
    candidate !== null &&
      typeof candidate === "object" &&
      !Array.isArray(candidate),
    "CREATOR_RECORD_INVALID",
    422,
  );
  const run = candidate as {
    run_id?: unknown;
    room_id?: unknown;
    pipeline_id?: unknown;
    state?: unknown;
    cancellation_pending?: unknown;
    automation?: { state?: unknown; next_attempt_at?: unknown };
  };
  assert(
    run.run_id === undefined || run.run_id === id,
    "CREATOR_RECORD_INVALID",
    422,
  );
  // Same binding for the room: the record and its continuation schedule
  // row are keyed by the storage room, and the continuation reader fails
  // closed when the body names a different room -- admitting such a body
  // here would schedule a poison row that blocks the whole due batch.
  // A missing room_id stays accepted, like a missing run_id above.
  assert(
    run.room_id === undefined || run.room_id === room,
    "CREATOR_RECORD_INVALID",
    422,
  );
  assert(
    typeof run.pipeline_id === "string" && hasVisibleContent(run.pipeline_id),
    "CREATOR_RECORD_INVALID",
    422,
  );
  const next = run.automation?.next_attempt_at;
  assert(
    next === undefined ||
      next === null ||
      // The schema requires a positive integer (.positive()): 0 is not a valid next attempt.
      // Past the ECMAScript Date range (8.64e15) a timestamp can never be
      // reached by the continuation clock, which caps now at that bound, so
      // scheduling it would park the run on a due time that never arrives.
      (typeof next === "number" &&
        Number.isSafeInteger(next) &&
        next > 0 &&
        next <= 8.64e15),
    "CREATOR_RECORD_INVALID",
    422,
  );
  // Fresh write admission: a settled run must not be newly scheduled.
  // Retained legacy bodies already carrying a timestamp are not rewritten
  // here -- read() and the continuation repair preserve them while
  // removing the due row. A pending cancellation's retry stays schedulable.
  assert(
    !freshWrite ||
      !(
        (run.state === "completed" ||
          run.state === "failed" ||
          run.state === "cancelled") &&
        run.cancellation_pending !== true &&
        typeof next === "number"
      ),
    "CREATOR_RECORD_INVALID",
    422,
  );
  // Fresh write admission: only "ready" automation carries a next
  // attempt. waiting_browser waits on the user's browser, the
  // continuation writer stores blocked_authority, blocked_review and
  // outcome_unknown with next_attempt_at null and deletes the schedule
  // row, and "finished" is the settled default; put() below schedules
  // purely from the timestamp, so admitting any non-ready state -- or
  // no state at all, which the schema defaults to finished -- with a
  // timestamp would schedule due work no automation state authorised.
  // Retained bodies stay readable.
  assert(
    !freshWrite ||
      !(typeof next === "number" && run.automation?.state !== "ready"),
    "CREATOR_RECORD_INVALID",
    422,
  );
  return run as {
    pipeline_id: string;
    automation?: { next_attempt_at?: number | null };
  };
}

// A review body is the creatorReview itself, so review_id/room_id sit at
// the top level (pruneReviews already reads $.expires_at from there). When
// present they must name the storage slot: otherwise two slots can carry
// one review_id, and a review for another room is read and pruned as this
// room's. Absent fields stay accepted, as with a legacy run_id.
function validateReviewIdentity(
  snapshot: Record<string, unknown>,
  room: string,
  id: string,
  code: string,
  status: number,
) {
  assert(
    (snapshot.review_id === undefined || snapshot.review_id === id) &&
      (snapshot.room_id === undefined || snapshot.room_id === room),
    code,
    status,
  );
}

// Proposal bodies also carry their own identity at the top level. Preserve
// legacy bodies without these fields, but never bind a named proposal or
// room to a different storage slot on either write path.
function validateProposalIdentity(
  snapshot: Record<string, unknown>,
  room: string,
  id: string,
) {
  assert(
    (snapshot.proposal_id === undefined || snapshot.proposal_id === id) &&
      (snapshot.room_id === undefined || snapshot.room_id === room),
    "CREATOR_RECORD_INVALID",
    422,
  );
}

export class CreatorPipelineRecords {
  constructor(
    private readonly sql: SqlLike,
    private readonly scope: Scope,
    private readonly archiveBytes = CREATOR_RETENTION.archiveBytes as number,
  ) {
    assert(
      Number.isSafeInteger(archiveBytes) && archiveBytes >= 0,
      "CREATOR_RETENTION_INVALID",
      500,
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,PRIMARY KEY(kind,id))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_records_scope ON creator_records(kind,owner,project,room)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_record_archive(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,archived_at TEXT NOT NULL,evidence_bytes INTEGER NOT NULL,PRIMARY KEY(kind,id))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_archive_usage(owner TEXT NOT NULL,project TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(owner,project))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_run_index(sequence INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,pipeline TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_run_history ON creator_run_index(owner,project,room,pipeline,sequence)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_run_active ON creator_run_index(owner,project,room,pipeline,archived,sequence)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_storage_migrations(name TEXT PRIMARY KEY)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_run_continuations(run_id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,due_at INTEGER NOT NULL,lease_until INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_continuation_due ON creator_run_continuations(owner,project,due_at)",
    );
    if (
      !rows(
        sql,
        "SELECT 1 FROM creator_storage_migrations WHERE name='run-index-v1'",
      ).length
    ) {
      const legacyRuns = rows<{
        id: string;
        owner: string;
        project: string;
        room: string;
        body: string;
        body_hash: string;
      }>(
        sql,
        "SELECT id,owner,project,room,body,body_hash FROM creator_records WHERE kind='run' ORDER BY rowid",
      );
      const parsed: {
        id: string;
        owner: string;
        project: string;
        room: string;
        pipeline: string;
      }[] = [];
      for (const row of legacyRuns) {
        let value: unknown;
        try {
          value = JSON.parse(row.body);
        } catch {
          throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
        }
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
        }
        assert(hash(value) === row.body_hash, "CREATOR_RECORD_CORRUPT", 500);
        const pipeline = (value as { run?: { pipeline_id?: unknown } }).run
          ?.pipeline_id;
        assert(
          typeof pipeline === "string" && pipeline.length > 0,
          "CREATOR_RECORD_CORRUPT",
          500,
        );
        parsed.push({
          id: row.id,
          owner: row.owner,
          project: row.project,
          room: row.room,
          pipeline,
        });
      }
      for (const item of parsed) {
        sql.exec(
          "INSERT OR IGNORE INTO creator_run_index(run_id,owner,project,room,pipeline,archived) VALUES(?,?,?,?,?,0)",
          item.id,
          item.owner,
          item.project,
          item.room,
          item.pipeline,
        );
      }
      sql.exec("INSERT INTO creator_storage_migrations VALUES('run-index-v1')");
    }
  }

  read<T>(kind: string, room: string, id: string): T {
    const row = rows<RecordRow>(
      this.sql,
      "SELECT body,body_hash FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=? UNION ALL SELECT body,body_hash FROM creator_record_archive WHERE kind=? AND id=? AND owner=? AND project=? AND room=? LIMIT 1",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    )[0];
    assert(row, "NOT_FOUND", 404);
    let value: T;
    try {
      value = JSON.parse(row.body) as T;
    } catch {
      throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
    }
    assert(hash(value) === row.body_hash, "CREATOR_RECORD_CORRUPT", 500);
    if (kind === "review")
      validateReviewIdentity(
        value as Record<string, unknown>,
        room,
        id,
        "CREATOR_RECORD_CORRUPT",
        500,
      );
    return value;
  }

  private assertSlot(kind: string, room: string, id: string) {
    const existing = rows<{ owner: string; project: string; room: string }>(
      this.sql, "SELECT owner,project,room FROM creator_records WHERE kind=? AND id=?",
      kind, id,
    )[0];
    assert(!existing || (existing.owner === this.scope.owner_id &&
      existing.project === this.scope.project_id && existing.room === room),
      "CREATOR_RECORD_SCOPE_CONFLICT", 409);
  }

  put(kind: string, room: string, id: string, value: unknown) {
    // A conditional SQL upsert alone is insufficient: a colliding foreign
    // run ID must not reach the globally keyed index or continuation rows.
    // The body's own run_id must also be the storage id: continuations
    // report the run_id from the body while the tables are keyed by the
    // storage id, so a mismatch makes failure recording silently no-op
    // (it looks the record up by the body's run_id and finds nothing).
    // A missing run_id stays accepted: legacy rows predate the field, and
    // the continuation reader already fails closed on those.
    const { body, snapshot, bodyHash } = serializeRecord(value, kind === "run");
    const runRecord = kind === "run" ? validateRunRecord(snapshot, id, room) : undefined;
    if (kind === "proposal") validateProposalIdentity(snapshot, room, id);
    if (kind === "review") {
      validateReviewIdentity(snapshot, room, id, "CREATOR_RECORD_INVALID", 422);
      // Refuse fresh records that retention cannot safely compare against
      // its positive safe-integer clock. Existing retained rows are unchanged.
      const expires = snapshot.expires_at;
      assert(
        typeof expires === "number" && Number.isSafeInteger(expires) && expires > 0,
        "CREATOR_RECORD_INVALID",
        422,
      );
    }
    this.assertSlot(kind, room, id);
    if (runRecord) {
      const indexed = rows<{ owner: string; project: string; room: string; pipeline: string }>(
        this.sql, "SELECT owner,project,room,pipeline FROM creator_run_index WHERE run_id=?", id,
      )[0];
      const continuation = rows<{ owner: string; project: string }>(
        this.sql, "SELECT owner,project FROM creator_run_continuations WHERE run_id=?", id,
      )[0];
      assert((!indexed || (indexed.owner === this.scope.owner_id &&
        indexed.project === this.scope.project_id && indexed.room === room && indexed.pipeline === runRecord.pipeline_id)) &&
        (!continuation || (continuation.owner === this.scope.owner_id && continuation.project === this.scope.project_id)),
        "CREATOR_RECORD_SCOPE_CONFLICT", 409);
    }
    assert(
      !rows(
        this.sql,
        "SELECT 1 FROM creator_record_archive WHERE kind=? AND id=?",
        kind,
        id,
      ).length,
      "CREATOR_RECORD_ARCHIVED",
      409,
    );
    this.sql.exec(
      "INSERT INTO creator_records VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body,body_hash=excluded.body_hash WHERE creator_records.owner=excluded.owner AND creator_records.project=excluded.project AND creator_records.room=excluded.room",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      body,
      bodyHash,
    );
    if (runRecord) {
      this.sql.exec(
        "INSERT OR IGNORE INTO creator_run_index(run_id,owner,project,room,pipeline) VALUES(?,?,?,?,?)",
        id,
        this.scope.owner_id,
        this.scope.project_id,
        room,
        runRecord.pipeline_id,
      );
      const next = runRecord.automation?.next_attempt_at;
      if (typeof next === "number")
        this.sql.exec(
          "INSERT INTO creator_run_continuations(run_id,owner,project,due_at) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET due_at=excluded.due_at WHERE creator_run_continuations.owner=excluded.owner AND creator_run_continuations.project=excluded.project",
          id,
          this.scope.owner_id,
          this.scope.project_id,
          next,
        );
      else
        this.sql.exec(
          "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
          id,
          this.scope.owner_id,
          this.scope.project_id,
        );
    }
  }

  all<T>(kind: string, room: string, limit = 100): T[] {
    assert(
      Number.isSafeInteger(limit) && limit > 0,
      "CREATOR_RETENTION_INVALID",
      422,
    );
    return rows<{ id: string }>(
      this.sql,
      "SELECT id FROM creator_records WHERE kind=? AND owner=? AND project=? AND room=? ORDER BY rowid DESC LIMIT ?",
      kind,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      limit,
    ).map((row) => this.read<T>(kind, room, row.id));
  }

  retentionRuns<T>(room: string): T[] {
    // Cross-room eligibility is proven in SQL, where json_extract reads
    // the first spelling of a field, while read() parses the last. A
    // twice-spelled body therefore cannot prove eligibility: it stays
    // out of retention (fail-closed) instead of entering on a state or
    // shared budget the parsed run does not have.
    return rows<{ id: string; room: string }>(
      this.sql,
      "SELECT id,room FROM creator_records WHERE kind='run' AND owner=? AND project=? AND (room=? OR CASE WHEN json_valid(body) THEN NOT EXISTS(SELECT 1 FROM json_tree(body) GROUP BY parent,key HAVING count(*)>1) AND json_extract(body,'$.run.shared_budget_id') IS NOT NULL AND json_extract(body,'$.run.state')<>'running' ELSE 1 END) ORDER BY rowid LIMIT 200",
      this.scope.owner_id,
      this.scope.project_id,
      room,
    ).map((row) => this.read<T>("run", row.room, row.id));
  }
  retentionProposals<T>(): T[] {
    return rows<{ id: string; room: string }>(
      this.sql,
      "SELECT id,room FROM creator_records WHERE kind='proposal' AND owner=? AND project=? ORDER BY rowid LIMIT 50",
      this.scope.owner_id,
      this.scope.project_id,
    ).map((row) => this.read<T>("proposal", row.room, row.id));
  }
  count(kind: string, room: string): number {
    return Number(
      rows<{ count: number }>(
        this.sql,
        "SELECT COUNT(*) AS count FROM creator_records WHERE kind=? AND owner=? AND project=? AND room=?",
        kind,
        this.scope.owner_id,
        this.scope.project_id,
        room,
      )[0].count,
    );
  }

  runs<T>(room: string, pipeline: string): T[] {
    return rows<{ run_id: string }>(
      this.sql,
      "SELECT run_id FROM creator_run_index WHERE owner=? AND project=? AND room=? AND pipeline=? AND archived=0 ORDER BY sequence DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      pipeline,
      CREATOR_RETENTION.activeRuns,
    ).map((row) => this.read<T>("run", room, row.run_id));
  }

  history<T>(
    room: string,
    pipeline: string,
    input: { cursor?: string; limit?: number },
  ) {
    const limit = input.limit ?? CREATOR_RETENTION.historyPage;
    assert(
      Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= CREATOR_RETENTION.historyPageMax,
      "CREATOR_HISTORY_INVALID",
      422,
    );
    const binding = hash({ ...this.scope, room, pipeline }).slice(7, 31);
    let before = Number.MAX_SAFE_INTEGER;
    if (input.cursor) {
      const cursor = /^([1-9][0-9]{0,15}):([a-f0-9]{24})$/.exec(input.cursor);
      assert(
        cursor &&
          cursor[2] === binding &&
          Number.isSafeInteger(Number(cursor[1])),
        "CREATOR_HISTORY_INVALID",
        422,
      );
      before = Number(cursor[1]);
    }
    const found = rows<{ run_id: string; sequence: number }>(
      this.sql,
      "SELECT run_id,sequence FROM creator_run_index WHERE owner=? AND project=? AND room=? AND pipeline=? AND sequence<? ORDER BY sequence DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      pipeline,
      before,
      limit + 1,
    );
    const page = found.slice(0, limit);
    return {
      runs: page.map((row) => this.read<T>("run", room, row.run_id)),
      next_cursor:
        found.length > limit
          ? `${page[page.length - 1].sequence}:${binding}`
          : null,
    };
  }

  pruneReviews(room: string, now: number) {
    assert(
      Number.isSafeInteger(now) && now > 0,
      "CREATOR_RETENTION_INVALID",
      422,
    );
    // Deletion is the one path that must not trust a stored body blindly:
    // read() refuses a body that is not a JSON object hashing to its
    // body_hash, so a valid-JSON body edited after storage (or one whose
    // expires_at is not the positive integer the review schema requires)
    // must fail closed here too, instead of being silently deleted when
    // the edited expiry has passed or silently retained forever when
    // json_extract compares a text/missing expiry against now.
    const expired: string[] = [];
    for (const row of rows<RecordRow & { id: string }>(
      this.sql,
      "SELECT id,body,body_hash FROM creator_records WHERE kind='review' AND owner=? AND project=? AND room=?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
    )) {
      let value: unknown;
      try {
        value = JSON.parse(row.body);
      } catch {
        throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
      }
      assert(
        value !== null && typeof value === "object" && !Array.isArray(value),
        "CREATOR_RECORD_CORRUPT",
        500,
      );
      assert(hash(value) === row.body_hash, "CREATOR_RECORD_CORRUPT", 500);
      assertNoDuplicateObjectKeys(row.body, "CREATOR_RECORD_CORRUPT");
      validateReviewIdentity(
        value as Record<string, unknown>,
        room,
        row.id,
        "CREATOR_RECORD_CORRUPT",
        500,
      );
      const expires = (value as { expires_at?: unknown }).expires_at;
      assert(
        typeof expires === "number" && Number.isInteger(expires) && expires > 0,
        "CREATOR_RECORD_CORRUPT",
        500,
      );
      if (expires <= now) expired.push(row.id);
    }
    // Delete by the verified ids, never by re-parsing the body in SQL:
    // JSON.parse keeps the last duplicate key while SQLite json_extract
    // returns the first, so a body edited to prepend a past expires_at
    // (same parsed value, same body_hash) would otherwise be deleted
    // even though the verified expiry is still in the future.
    for (const id of expired) {
      this.sql.exec(
        "DELETE FROM creator_records WHERE kind='review' AND id=? AND owner=? AND project=? AND room=?",
        id,
        this.scope.owner_id,
        this.scope.project_id,
        room,
      );
    }
  }

  archive(
    kind: "run" | "proposal" | "planning_goal",
    room: string,
    id: string,
    value: unknown,
    at: string,
    retainedEvidenceBytes = 0,
  ) {
    this.assertSlot(kind, room, id);
    assert(
      !rows(
        this.sql,
        "SELECT 1 FROM creator_record_archive WHERE kind=? AND id=?",
        kind,
        id,
      ).length,
      "CREATOR_RECORD_ARCHIVED",
      409,
    );
    let indexedPipeline: string | undefined;
    if (kind === "run") {
      const indexed = rows<{ owner: string; project: string; room: string; pipeline: string }>(
        this.sql, "SELECT owner,project,room,pipeline FROM creator_run_index WHERE run_id=?", id,
      )[0];
      assert(indexed && indexed.owner === this.scope.owner_id &&
        indexed.project === this.scope.project_id && indexed.room === room,
        "CREATOR_RECORD_SCOPE_CONFLICT", 409);
      indexedPipeline = indexed.pipeline;
    }
    // Archive moves a stored record: a never-stored id must not gain an
    // archive row that read() would later return as if it had been stored.
    // Runs already prove existence through the run-index check above; this
    // covers proposal and planning_goal, which have no index.
    const live = rows<{ id: string; body_hash: string }>(
      this.sql,
      "SELECT id,body_hash FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=?",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    )[0];
    assert(live, "NOT_FOUND", 404);
    const { body, snapshot, bodyHash } = serializeRecord(value, kind === "run");
    // Shape guard as in put(), minus fresh-write scheduling admission: an
    // archived run body must remain a valid run record matching both its
    // storage id and its indexed pipeline, but a retained legacy body is
    // archived verbatim and its continuation row is deleted below.
    if (kind === "run") {
      const runRecord = validateRunRecord(snapshot, id, room, false);
      assert(
        runRecord.pipeline_id === indexedPipeline,
        "CREATOR_RECORD_SCOPE_CONFLICT",
        409,
      );
    }
    if (kind === "proposal") validateProposalIdentity(snapshot, room, id);
    // Archive moves the stored record, so the body it writes must be that
    // record's body: a different one (a stale snapshot taken before a newer
    // put(), or a body never stored under this slot) would delete the live
    // row and leave read() returning a history that was never stored,
    // destroying the newer stored body with it. The canonical hash makes
    // the comparison semantic, so key order and number spelling in the
    // caller's copy do not matter.
    assert(
      bodyHash === live.body_hash,
      "CREATOR_RECORD_CHANGED",
      409,
    );
    assert(
      Number.isSafeInteger(retainedEvidenceBytes) && retainedEvidenceBytes >= 0,
      "CREATOR_ARCHIVE_CAPACITY",
      409,
    );
    const size = bytes(body) + retainedEvidenceBytes;
    const rawUsage = rows<{ bytes: unknown }>(
      this.sql,
      "SELECT bytes FROM creator_archive_usage WHERE owner=? AND project=?",
      this.scope.owner_id,
      this.scope.project_id,
    )[0]?.bytes;
    const usage = rawUsage === undefined ? 0 : rawUsage;
    assert(
      typeof usage === "number" && Number.isSafeInteger(usage) && usage >= 0,
      "CREATOR_RECORD_CORRUPT",
      500,
    );
    assert(
      Number.isSafeInteger(size) &&
        size > 0 &&
        Number.isSafeInteger(usage + size) &&
        usage + size <= this.archiveBytes,
      "CREATOR_ARCHIVE_CAPACITY",
      409,
    );
    this.sql.exec(
      "INSERT INTO creator_record_archive VALUES(?,?,?,?,?,?,?,?,?)",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      body,
      bodyHash,
      at,
      size,
    );
    this.sql.exec(
      "INSERT INTO creator_archive_usage VALUES(?,?,?) ON CONFLICT(owner,project) DO UPDATE SET bytes=excluded.bytes",
      this.scope.owner_id,
      this.scope.project_id,
      usage + size,
    );
    this.sql.exec(
      "DELETE FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=?",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    );
    if (kind === "run")
      this.sql.exec(
        "UPDATE creator_run_index SET archived=1 WHERE run_id=? AND owner=? AND project=?",
        id,
        this.scope.owner_id,
        this.scope.project_id,
      );
    if (kind === "run")
      this.sql.exec(
        "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
        id,
        this.scope.owner_id,
        this.scope.project_id,
      );
  }
}
