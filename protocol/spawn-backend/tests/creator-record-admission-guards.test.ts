import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { hash, type SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";

const scope = { owner_id: "owner", project_id: "project" };
const at = "2026-12-01T00:00:00.000Z";

function withRecords(test: (records: CreatorPipelineRecords, db: DatabaseSync) => void) {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const statement = db.prepare(query);
      if (statement.columns().length > 0)
        return statement.all(...(params as never[])) as T[];
      statement.run(...(params as never[]));
      return [] as T[];
    },
  };
  try {
    test(new CreatorPipelineRecords(sql, scope), db);
  } finally {
    db.close();
  }
}
const invalid = () => expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 });

describe("creator proposal slot binding", () => {
  it("rejects mismatched proposal or room identities before inserting or replacing", () => {
    withRecords((records) => {
      const original = { proposal_id: "p1", room_id: "r1", title: "original" };
      records.put("proposal", "r1", "p1", original);
      for (const value of [
        { proposal_id: "other", room_id: "r1" },
        { proposal_id: "p1", room_id: "other" },
        { proposal_id: null, room_id: "r1" },
        { proposal_id: "p1", room_id: 42 },
        { toJSON: () => ({ proposal_id: "other", room_id: "r1" }) },
      ]) {
        expect(() => records.put("proposal", "r1", "p1", value)).toThrow(invalid());
        expect(records.read("proposal", "r1", "p1")).toEqual(original);
      }
      expect(() => records.put("proposal", "r1", "new", { proposal_id: "other" })).toThrow(invalid());
      expect(records.count("proposal", "r1")).toBe(1);
    });
  });

  it("rejects archiving an exact retained proposal whose identity belongs to another slot", () => {
    for (const value of [
      { proposal_id: "other", room_id: "r1" },
      { proposal_id: "p1", room_id: "other" },
    ]) withRecords((records, db) => {
      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "proposal", "p1", scope.owner_id, scope.project_id, "r1", JSON.stringify(value), hash(value),
      );
      expect(() => records.archive("proposal", "r1", "p1", value, at)).toThrow(invalid());
      expect(records.read("proposal", "r1", "p1")).toEqual(value);
      expect(db.prepare("SELECT COUNT(*) AS n FROM creator_record_archive").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM creator_archive_usage").get()).toEqual({ n: 0 });
      expect(records.count("proposal", "r1")).toBe(1);
    });
  });

  it("continues to accept matching and legacy partial proposal bodies", () => {
    withRecords((records) => {
      const matching = [
        { proposal_id: "p1", room_id: "r1", title: "complete" },
        { proposal_id: "p2", title: "legacy missing room" },
        { room_id: "r1", title: "legacy missing id" },
        { title: "legacy missing both" },
      ];
      matching.forEach((body, i) => {
        const id = "p" + (i + 1);
        records.put("proposal", "r1", id, body);
        records.archive("proposal", "r1", id, body, at);
        expect(records.read("proposal", "r1", id)).toEqual(body);
      });
    });
  });
});

describe("creator review expiry admission", () => {
  it("rejects all non-positive-safe-integer expiry values without replacing retained records", () => {
    withRecords((records) => {
      const existing = { review_id: "v1", room_id: "r1", expires_at: 2_000 };
      records.put("review", "r1", "v1", existing);
      for (const value of [undefined, null, "1000", false, {}, 1.5, 0, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => records.put("review", "r1", "v1", { expires_at: value })).toThrow(invalid());
        expect(records.read("review", "r1", "v1")).toEqual(existing);
      }
      expect(() => records.put("review", "r1", "v2", {})).toThrow(invalid());
      expect(records.count("review", "r1")).toBe(1);
    });
  });

  it("prunes valid reviewed records at their exact expiry while retaining valid future rows", () => {
    withRecords((records) => {
      records.put("review", "r1", "expired", { expires_at: 1 });
      records.put("review", "r1", "future", { expires_at: Number.MAX_SAFE_INTEGER });
      records.pruneReviews("r1", 1);
      expect(records.count("review", "r1")).toBe(1);
      expect(records.read("review", "r1", "future")).toEqual({ expires_at: Number.MAX_SAFE_INTEGER });
    });
  });

  it("preserves malformed retained bodies and existing fail-closed prune behavior", () => {
    withRecords((records, db) => {
      const legacy = { expires_at: "1000" };
      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "review", "legacy", scope.owner_id, scope.project_id, "r1", JSON.stringify(legacy), hash(legacy),
      );
      records.put("review", "r1", "valid", { expires_at: 1_000 });
      expect(records.read("review", "r1", "legacy")).toEqual(legacy);
      expect(() => records.pruneReviews("r1", 2_000)).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }),
      );
      expect(records.count("review", "r1")).toBe(2);
    });
  });
});
