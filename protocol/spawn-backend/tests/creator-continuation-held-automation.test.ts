import { describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import {
  creatorContinuationNextAt,
  creatorContinuations,
  recordCreatorContinuationFailure,
} from "../src/core/creator-pipeline-continuation";
import type { SqlLike } from "../src/common";

const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const session = {
  session_ref: "fixture-session", session_epoch: 1, scope,
  expires_at_ms: 999_999_999,
};
const foreign = { owner_id: "other-owner", project_id: "other-project" };
const DUE = 1_000;
const NOW = 10_000;
const heldStates = ["blocked_authority", "blocked_review", "outcome_unknown", "finished", "waiting_browser"] as const;
type AutomationState = typeof heldStates[number] | "ready";

function fixture() {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (statement.columns().length > 0)
        return statement.all(...args as SQLInputValue[]) as T[];
      statement.run(...args as SQLInputValue[]);
      return [];
    },
  };
  const records = new CreatorPipelineRecords(sql, scope);
  function put(automationState: AutomationState, cancellation = false, next: number | null = null) {
    records.put("run", "room", "run", {
      run: {
        run_id: "run", pipeline_id: "pipeline", room_id: "room", revision: 1,
        state: "running", progression: "automatic", cancellation_pending: cancellation,
        automation: { state: automationState, next_attempt_at: next },
        nodes: [{ node_id: "node", state: "running" }],
        updated_at: new Date(DUE).toISOString(),
      },
      continuation_session: session,
    });
  }
  function read() {
    return db.prepare("SELECT body,body_hash FROM creator_records WHERE kind='run' AND id='run' AND owner=? AND project=?").get(scope.owner_id, scope.project_id)!;
  }
  function fail(original: ReturnType<typeof creatorContinuations>[number]) {
    db.exec("BEGIN IMMEDIATE");
    try {
      recordCreatorContinuationFailure(sql, scope, original, { code: "TEMPORARY" }, NOW);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  put("ready", false, DUE);
  const [original] = creatorContinuations(sql, scope, NOW);
  return { db, sql, records, put, read, fail, original };
}

describe("failure recording preserves held Creator automation", () => {
  for (const state of heldStates) {
    for (const retainedSchedule of [true, false]) {
      it(`preserves ${state} with ${retainedSchedule ? "retained" : "removed"} schedule`, () => {
        const f = fixture();
        try {
          // The canonical writer commits this hold with no next attempt.
          f.put(state);
          expect(creatorContinuationNextAt(f.sql, scope)).toBeNull();
          if (retainedSchedule) {
            // Local-only legacy retained schedule fixture; no external action.
            f.sql.exec(
              "INSERT INTO creator_run_continuations(run_id,owner,project,due_at,lease_until,attempts) VALUES(?,?,?,?,0,0)",
              "run", scope.owner_id, scope.project_id, DUE,
            );
          }
          const body = f.read();
          const other = new CreatorPipelineRecords(f.sql, foreign);
          other.put("run", "other-room", "other-run", {
            run: {
              run_id: "other-run", pipeline_id: "pipeline", room_id: "other-room",
              state: "running", revision: 1, automation: { state: "ready", next_attempt_at: DUE },
            },
          });
          f.fail(f.original);
          expect(f.read()).toEqual(body);
          expect(creatorContinuationNextAt(f.sql, scope)).toBeNull();
          expect(creatorContinuations(f.sql, scope, NOW)).toEqual([]);
          expect(creatorContinuationNextAt(f.sql, foreign)).toBe(DUE);
          // Repeated late failure cannot reopen the scheduling decision.
          f.fail(f.original);
          expect(f.read()).toEqual(body);
          expect(creatorContinuationNextAt(f.sql, scope)).toBeNull();
        } finally { f.db.close(); }
      });
    }
    it(`retains the pending cancellation recovery for ${state}`, () => {
      const f = fixture();
      try {
        f.put(state, true);
        f.fail(f.original);
        expect(creatorContinuationNextAt(f.sql, scope)).toBe(NOW + 30_000);
        expect(f.records.read("run", "room", "run")).toMatchObject({
          run: {
            cancellation_pending: true, revision: 2,
            automation: { state: "ready", next_attempt_at: NOW + 30_000 },
          },
        });
        expect(creatorContinuations(f.sql, scope, NOW + 30_000)).toHaveLength(1);
      } finally { f.db.close(); }
    });
  }
  it("retains ordinary automatic failure retry after the attempt cleared its schedule", () => {
    const f = fixture();
    try {
      f.put("ready");
      f.fail(f.original);
      expect(creatorContinuationNextAt(f.sql, scope)).toBe(NOW + 30_000);
      expect(f.records.read("run", "room", "run")).toMatchObject({
        run: { revision: 2, automation: { state: "ready", next_attempt_at: NOW + 30_000 } },
      });
    } finally { f.db.close(); }
  });
  it("preserves the current schedule when the late failure uses a different session epoch", () => {
    const f = fixture();
    try {
      f.put("blocked_review");
      f.sql.exec(
        "INSERT INTO creator_run_continuations(run_id,owner,project,due_at,lease_until,attempts) VALUES(?,?,?,?,0,0)",
        "run", scope.owner_id, scope.project_id, DUE,
      );
      const body = f.read();
      f.fail({ ...f.original, session: { ...session, session_epoch: 2 } });
      expect(f.read()).toEqual(body);
      expect(creatorContinuationNextAt(f.sql, scope)).toBe(DUE);
    } finally { f.db.close(); }
  });
});
