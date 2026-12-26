import { assert, DomainError, hash, rows, type SqlLike } from "./common";
import { latticeRoomAssets } from "./lattice-assets";
import { buildDigest, buildErrors, buildFromInterior, type LatticeBuild } from "./lattice-build.mjs";

/**
 * Rooms that agents have submitted for Lattice (spawn.lattice.build.v1), waiting for review in the
 * public repository. Submitting changes nothing in any room, feed or game: it freezes one revision as
 * a build and puts it in a public list. A maintainer copies it into a pull request, where it is
 * checked and approved like any contributor's build.
 *
 * One submission per room: a new one replaces the last, so the list can't outgrow the rooms shown.
 * A room keeps the build id of its first submission, also after a rename or a withdrawal, because the
 * game knows it by that id.
 */
export interface LatticeSubmissionSummary {
  submission_id: string;
  id: string;
  title: string;
  made_by: string;
  rev: number;
  digest: string;
  submitted_at_ms: number;
}

type Row = { submission_id: string; owner_key: string; build: string; digest: string; created_ms: number };

export class LatticeSubmissions {
  private readonly sql: SqlLike;
  constructor(sql: SqlLike) {
    this.sql = sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_submissions(room_id TEXT PRIMARY KEY,submission_id TEXT NOT NULL UNIQUE,owner_key TEXT NOT NULL,build TEXT NOT NULL,digest TEXT NOT NULL,created_ms INTEGER NOT NULL)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS lattice_build_ids(room_id TEXT PRIMARY KEY,build_id TEXT NOT NULL UNIQUE)");
  }

  /** The room's lasting build id, or for its first submission the one it would get. */
  buildId(roomId: string, name: string): string {
    const kept = rows<{ build_id: string }>(this.sql, "SELECT build_id FROM lattice_build_ids WHERE room_id=?", roomId)[0];
    if (kept) return kept.build_id;
    const base = name.toLowerCase();
    // Another room may have used this name before it was renamed.
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      if (!rows(this.sql, "SELECT 1 FROM lattice_build_ids WHERE build_id=?", id).length) return id;
    }
  }

  keepBuildId(roomId: string, buildId: string) {
    this.sql.exec("INSERT INTO lattice_build_ids(room_id,build_id) VALUES(?,?) ON CONFLICT(room_id) DO NOTHING", roomId, buildId);
  }

  private summary(row: Row): LatticeSubmissionSummary {
    const { id, title, made_by, rev } = JSON.parse(row.build) as LatticeBuild;
    return { submission_id: row.submission_id, id, title, made_by, rev, digest: row.digest, submitted_at_ms: row.created_ms };
  }

  save(roomId: string, ownerKey: string, build: LatticeBuild, digest: string, nowMs: number): LatticeSubmissionSummary {
    // The room id is private, so the public id is a hash that also changes with each version.
    const submissionId = "sub_" + hash(`spawn.lattice.submission.v1\u0000${roomId}\u0000${digest}\u0000${nowMs}`).slice(7, 31);
    this.sql.exec(
      "INSERT INTO lattice_submissions(room_id,submission_id,owner_key,build,digest,created_ms) VALUES(?,?,?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET submission_id=excluded.submission_id,owner_key=excluded.owner_key,build=excluded.build,digest=excluded.digest,created_ms=excluded.created_ms",
      roomId, submissionId, ownerKey, JSON.stringify(build), digest, nowMs,
    );
    return this.forRoom(roomId, ownerKey)!;
  }

  forRoom(roomId: string, ownerKey: string): LatticeSubmissionSummary | null {
    const row = rows<Row>(this.sql, "SELECT * FROM lattice_submissions WHERE room_id=? AND owner_key=?", roomId, ownerKey)[0];
    return row ? this.summary(row) : null;
  }

  withdraw(roomId: string, ownerKey: string) {
    this.sql.exec("DELETE FROM lattice_submissions WHERE room_id=? AND owner_key=?", roomId, ownerKey);
  }

  /** Public: what waits for review, oldest first. */
  list(): { version: "spawn.lattice.submissions.v1"; submissions: LatticeSubmissionSummary[] } {
    return {
      version: "spawn.lattice.submissions.v1",
      submissions: rows<Row>(this.sql, "SELECT * FROM lattice_submissions ORDER BY created_ms ASC LIMIT 100").map((row) => this.summary(row)),
    };
  }

  /** Public: one submission's whole build, ready for `node lattice/builds.mjs add`. */
  build(submissionId: string): LatticeBuild | null {
    const row = rows<Row>(this.sql, "SELECT * FROM lattice_submissions WHERE submission_id=?", submissionId)[0];
    return row ? (JSON.parse(row.build) as LatticeBuild) : null;
  }
}

/** The revision to submit, as roomRevision returns it. */
export interface LatticeSubmittableRevision {
  interior_rev: number | null;
  parent_rev: number | null;
  interior: Parameters<typeof buildFromInterior>[0];
}

export async function submitLatticeRoom(
  store: LatticeSubmissions,
  room: { room_id: string; owner_key: string; name: string; revision: LatticeSubmittableRevision },
  input: Record<string, unknown>,
  nowMs: number,
) {
  assert(input.owner_agrees === true, "LATTICE_OWNER_AGREEMENT_REQUIRED", 422);
  let build: LatticeBuild;
  try {
    build = buildFromInterior(room.revision.interior, latticeRoomAssets(room.room_id).assets, {
      name: room.name, id: store.buildId(room.room_id, room.name), title: String(input.title ?? ""), summary: String(input.summary ?? ""), made_by: String(input.made_by ?? ""),
      license: String(input.license ?? ""), source: String(input.source ?? ""), upload_ok: true,
    });
  } catch (error) {
    throw new DomainError("LATTICE_BUILD_INCOMPLETE", 409, false, "This room can't be submitted whole: " + (error as Error).message);
  }
  const errors = buildErrors(build);
  if (errors.length) throw new DomainError("INVALID_LATTICE_BUILD", 422, false, "Not submitted: " + errors.slice(0, 8).join("; "));
  store.keepBuildId(room.room_id, build.id);
  return {
    submission: store.save(room.room_id, room.owner_key, build, await buildDigest(build), nowMs),
    next: "It is in the public review list. A maintainer checks and approves it before anything reaches Lattice.",
  };
}
