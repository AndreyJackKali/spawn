import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM module
import { PrivateEngineeringCoordination } from "../src/core/private-engineering-coordination.mjs";
import { canonicalJson } from "../src/core/research-exchange.mjs";

const H = (v: unknown) =>
  "sha256:" +
  createHash("sha256")
    .update(typeof v === "string" ? v : canonicalJson(v))
    .digest("hex");

const engineering = {
  owner_id: "eng-owner",
  project_id: "eng-proj",
  room_id: "eng-room",
  room_revision: 1,
};
const coordinator = {
  owner_id: "coord-owner",
  project_id: "coord-proj",
  installation_id: "coord-inst",
  bot_id: "coord-bot",
  client_id: "coord-client",
  grant_epoch: 1,
  room_policy_revision: 1,
  room_id: "coord-room",
};
const executor = {
  owner_id: engineering.owner_id,
  project_id: engineering.project_id,
  installation_id: "exec-inst",
  bot_id: "exec-bot",
  client_id: "exec-client",
  grant_epoch: 1,
  room_policy_revision: 1,
  room_id: engineering.room_id,
};
const brief = "Benchmark test brief.";
const baseTerms = {
  version: "spawn.private-engineering-coordination.v1",
  task_ref: "task-1",
  engineering,
  coordinator,
  executor,
  repository: "example/spawn",
  commit: "a".repeat(40),
  brief_sha256: H(brief),
  delivery_ms: 60_000,
  expires_at_ms: 200_000,
};

function createFixture() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  let depth = 0;
  const atomic = <T,>(fn: () => T): T => {
    if (depth) return fn();
    depth++;
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth--;
    }
  };
  const owners = new Map([
    ["eng-session", { owner_id: engineering.owner_id, project_id: engineering.project_id }],
    ["coord-session", { owner_id: coordinator.owner_id, project_id: coordinator.project_id }],
  ]);
  const installs = new Map([
    [
      coordinator.installation_id,
      {
        ...coordinator,
        state: "active",
        room_ids: [coordinator.room_id],
        scopes: ["engineering:coordinate"],
        expires_at_ms: 300_000,
      },
    ],
    [
      executor.installation_id,
      {
        ...executor,
        state: "active",
        room_ids: [executor.room_id],
        scopes: ["jobs:read_assigned", "jobs:accept", "jobs:progress", "jobs:submit", "artifacts:write_job"],
        expires_at_ms: 300_000,
      },
    ],
  ]);
  const principal = {
    ...coordinator,
    grant_id: coordinator.installation_id,
    room_ids: [coordinator.room_id],
    job_ids: [],
    scopes: ["engineering:coordinate"],
    expires_at_ms: 50_000,
  };
  const ports = {
    owner: (s: string) => owners.get(s),
    principal: (s: string) => (s === "coord-token" ? principal : null),
    room: () => ({
      owner_id: engineering.owner_id,
      project_id: engineering.project_id,
      room_id: engineering.room_id,
      revision: engineering.room_revision,
      visibility: "private",
      kind: "coding",
    }),
    installation: (_owner: unknown, id: string) => installs.get(id) ?? null,
  };
  const savedAssignments = new Map<string, Record<string, unknown>>();
  const readCalls: unknown[] = [];
  const assignments = {
    create(
      owner: { owner_id: string; project_id: string },
      exec: { installation_id: string; bot_id: string; grant_epoch: number },
      room: { room_id: string; revision: number },
      createKey: string,
      input: { brief: string; delivery_ms: number },
    ) {
      const assignment_id =
        "owner_assignment_" + H([owner.owner_id, owner.project_id, createKey]).slice(7);
      const immutable = {
        schema: "spawn.owner-assignment.v1",
        kind: "owner_assignment",
        assignment_id,
        owner_id: owner.owner_id,
        project_id: owner.project_id,
        room_id: room.room_id,
        room_revision: room.revision,
        installation_id: exec.installation_id,
        bot_id: exec.bot_id,
        grant_epoch: exec.grant_epoch,
        brief: input.brief,
        brief_hash: H(input.brief).slice(7),
        input_manifest_hashes: [],
        created_at_ms: 1000,
        deadline_at_ms: 1000 + input.delivery_ms,
      };
      const record = {
        ...immutable,
        assignment_hash: H(immutable).slice(7),
        state: "queued",
        revision: 0,
      };
      savedAssignments.set(assignment_id, record);
      return record;
    },
    read(id: unknown) {
      readCalls.push(id);
      return typeof id === "string" ? (savedAssignments.get(id) ?? null) : null;
    },
    view(a: { state: string }) {
      return { availability: a.state };
    },
  };
  const store = new PrivateEngineeringCoordination({
    sql,
    atomic,
    canonicalJson,
    hash: H,
    ports,
    assignments,
    now: () => 1000,
  });
  return { store, sql, readCalls, close: () => db.close() };
}

describe("PrivateEngineeringCoordination stored terms canonicalization and original validation", () => {
  it("maps non-canonical stored terms to PRIVATE_ENGINEERING_ORIGINAL_CHANGED instead of raw RESEARCH_INVALID", () => {
    const f = createFixture();
    try {
      const g = f.store.offer("eng-session", baseTerms);
      const row = (
        f.sql.exec("SELECT body FROM private_engineering_coordination_v1 WHERE id=?", g.grant_id) as {
          body: string;
        }[]
      )[0];
      const tampered = JSON.parse(row.body);
      tampered.terms = { "bad key": 1.5 };
      f.sql.exec(
        "UPDATE private_engineering_coordination_v1 SET body=? WHERE id=?",
        JSON.stringify(tampered),
        g.grant_id,
      );

      expect(() => f.store.accept("coord-session", g.grant_id)).toThrow(
        /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
      );
      expect(() => f.store.status("coord-token", g.grant_id)).toThrow(
        /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
      );
    } finally {
      f.close();
    }
  });

  it("refuses malformed stored original records on dispatched and revoked grants with PRIVATE_ENGINEERING_ORIGINAL_CHANGED", () => {
    const malformedOriginals: unknown[] = [
      {},
      "bad",
      { "bad key": 1.5 },
      { assignment_id: "owner_assignment_" + "0".repeat(64), assignment_hash: "b".repeat(64) },
      { assignment_id: "wrong", assignment_hash: "not-hex" },
    ];
    for (const badOriginal of malformedOriginals) {
      const f = createFixture();
      try {
        const g = f.store.offer("eng-session", baseTerms);
        f.store.accept("coord-session", g.grant_id);
        f.store.request("coord-token", g.grant_id);
        f.store.dispatch("eng-session", g.grant_id, brief);
        f.readCalls.length = 0;

        const row = (
          f.sql.exec("SELECT body FROM private_engineering_coordination_v1 WHERE id=?", g.grant_id) as {
            body: string;
          }[]
        )[0];
        const tampered = JSON.parse(row.body);
        tampered.original = badOriginal;
        f.sql.exec(
          "UPDATE private_engineering_coordination_v1 SET body=? WHERE id=?",
          JSON.stringify(tampered),
          g.grant_id,
        );

        expect(() => f.store.dispatch("eng-session", g.grant_id, brief)).toThrow(
          /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
        );
        expect(() => f.store.status("coord-token", g.grant_id)).toThrow(
          /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
        );
        expect(() => f.store.reviewOriginal(g.grant_id)).toThrow(
          /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
        );
        expect(() => f.store.revoke("eng-session", g.grant_id)).toThrow(
          /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
        );
        expect(f.readCalls).toEqual([]);

        tampered.state = "revoked";
        f.sql.exec(
          "UPDATE private_engineering_coordination_v1 SET state='revoked', body=? WHERE id=?",
          JSON.stringify(tampered),
          g.grant_id,
        );
        expect(() => f.store.revoke("eng-session", g.grant_id)).toThrow(
          /^PRIVATE_ENGINEERING_ORIGINAL_CHANGED$/,
        );
      } finally {
        f.close();
      }
    }
  });

  it("keeps sound dispatched and revoked grants working", () => {
    const f = createFixture();
    try {
      const g = f.store.offer("eng-session", baseTerms);
      f.store.accept("coord-session", g.grant_id);
      f.store.request("coord-token", g.grant_id);
      const dispatched = f.store.dispatch("eng-session", g.grant_id, brief);
      expect(dispatched.state).toBe("dispatched");
      expect(f.store.status("coord-token", g.grant_id).assignment_state).toBe("queued");
      expect(f.store.reviewOriginal(g.grant_id).original.assignment_id).toBe(dispatched.assignment_id);
      const revoked = f.store.revoke("eng-session", g.grant_id);
      expect(revoked.state).toBe("revoked");
      expect(revoked.assignment_id).toBe(dispatched.assignment_id);
    } finally {
      f.close();
    }
  });
});
