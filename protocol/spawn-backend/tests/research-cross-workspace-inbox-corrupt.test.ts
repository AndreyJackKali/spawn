import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { crossWorkspaceResearchExchange } from "../src/core/research-cross-workspace.mjs";

const H = (s: string): string =>
  "sha256:" + createHash("sha256").update(s).digest("hex");
const P = (owner_id: string, project_id: string) => ({
  owner_id,
  project_id,
  wallet_public_key: "fixture-" + owner_id,
});
const A = P("owner-a", "project-a");
const B = P("owner-b", "project-b");
const room = (p: { owner_id: string; project_id: string }, room_id: string, revision = 1) => ({
  owner_id: p.owner_id,
  project_id: p.project_id,
  room_id,
  revision,
});
const a = room(A, "main");
const b = room(B, "contributor");
const spec = {
  version: "spawn.research.cross-workspace.v1",
  assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
  coordinator: a,
  participant: b,
  thread_ref: "thread",
  expires_at_ms: 90000,
};

type Binding = { session_ref: string; session_epoch: number; scope: unknown; expires_at_ms: number };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "research-cross-inbox-corrupt-"));
  const db = new DatabaseSync(join(dir, "auth.sqlite"));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql = { exec: (q: string, ...p: any[]) => db.prepare(q).all(...p) };
  const clock = 1000;
  const workspaceRooms = new Map<string, unknown>();
  db.exec("CREATE TABLE IF NOT EXISTS fixture_sessions(ref TEXT PRIMARY KEY,body TEXT NOT NULL)");

  const install = (p: { owner_id: string; project_id: string }, n: number): Binding => {
    const binding: Binding = {
      session_ref: "session-" + p.owner_id + "-" + n,
      session_epoch: 1,
      scope: { owner_id: p.owner_id, project_id: p.project_id },
      expires_at_ms: 100000,
    };
    db.prepare("INSERT INTO fixture_sessions VALUES(?,?)").run(
      binding.session_ref,
      JSON.stringify({ principal: p, binding, active: true }),
    );
    return binding;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const resolve = (s: any) => {
    const row = db.prepare("SELECT body FROM fixture_sessions WHERE ref=?").get(s.session_ref) as
      | { body: string }
      | undefined;
    const record = row && JSON.parse(row.body);
    if (!record?.active || !(record.binding.expires_at_ms > clock)) throw Error("UNAUTHENTICATED");
    return { principal: record.principal, binding: record.binding };
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const transaction = (bindings: any[], fn: (xs: any[]) => unknown) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const current = bindings.map(resolve);
      const v = fn(current);
      db.exec("COMMIT");
      return v;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  const auth = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withCurrentManagedSession(s: unknown, bnd: any, fn: (x: any) => unknown) {
      if (s !== sql) throw Error("SQL_MISMATCH");
      return transaction([bnd], (xs) => fn(xs[0]));
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withCurrentManagedSessions(s: unknown, bs: any[], fn: (xs: any[]) => unknown) {
      if (s !== sql) throw Error("SQL_MISMATCH");
      return transaction(bs, fn);
    },
  };
  const roomKey = (x: { owner_id: string; project_id: string; room_id: string }) =>
    [x.owner_id, x.project_id, x.room_id].join("/");
  for (const x of [a, b]) {
    workspaceRooms.set(roomKey(x), { ...x, visibility: "public", kind: "research" });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const observeRoom = async (current: any, expected: any) => {
    if (current.principal.owner_id !== expected.owner_id) throw Error("ROOM_OWNER");
    if (current.principal.project_id !== expected.project_id) throw Error("ROOM_PROJECT");
    return structuredClone(workspaceRooms.get(roomKey(expected)));
  };
  const sa = install(A, 1);
  const sb = install(B, 1);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = (binding: any, command: unknown) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (crossWorkspaceResearchExchange as any)(
      { sql, auth, hash: H, noSecrets: () => true, observeRoom, now: () => clock },
      binding,
      command,
    );
  const close = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, sa, sb, call, close };
}

describe("research-cross-workspace inbox corrupt stored rows", () => {
  it("reports malformed JSON in research_cross_messages_v1 during inbox as RESEARCH_CROSS_CORRUPT", async () => {
    const h = setup();
    try {
      const joined = (await h.call(h.sa, { operation: "join", spec })) as { exchange_id: string };
      await h.call(h.sb, { operation: "join", spec });
      await h.call(h.sa, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "original-1",
        message_id: "message-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      });

      h.db
        .prepare("UPDATE research_cross_messages_v1 SET body='not json{' WHERE exchange_id=?")
        .run(joined.exchange_id);

      await expect(
        h.call(h.sb, { operation: "inbox", exchange_id: joined.exchange_id, after_sequence: 0 }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("reports non-canonical stored message envelope as RESEARCH_CROSS_CORRUPT instead of RESEARCH_INVALID", async () => {
    const h = setup();
    try {
      const joined = (await h.call(h.sa, { operation: "join", spec })) as { exchange_id: string };
      await h.call(h.sb, { operation: "join", spec });
      const sent = (await h.call(h.sa, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "original-1",
        message_id: "message-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      })) as { delivery_id: string };

      h.db
        .prepare("UPDATE research_cross_messages_v1 SET body=? WHERE exchange_id=?")
        .run(JSON.stringify({ exchange_id: joined.exchange_id, envelope: { "bad key": 1.5 } }), joined.exchange_id);

      await expect(
        h.call(h.sb, { operation: "read", exchange_id: joined.exchange_id, delivery_id: sent.delivery_id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");

      await expect(
        h.call(h.sb, { operation: "inbox", exchange_id: joined.exchange_id, after_sequence: 0 }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("still lists and paginates sound delivered counterparty messages in sequence order", async () => {
    const h = setup();
    try {
      const joined = (await h.call(h.sa, { operation: "join", spec })) as { exchange_id: string };
      await h.call(h.sb, { operation: "join", spec });
      const r1 = (await h.call(h.sa, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "original-1",
        message_id: "message-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      })) as { delivery_id: string };
      await h.call(h.sb, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "original-2",
        message_id: "message-2",
        sequence: 2,
        reply_to: "message-1",
        payload: { kind: "accept", reason: "Accepted" },
      });
      const r3 = (await h.call(h.sa, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "original-3",
        message_id: "message-3",
        sequence: 3,
        reply_to: "message-2",
        payload: { kind: "clarify", text: "Extra detail" },
      })) as { delivery_id: string };

      const page = (await h.call(h.sb, {
        operation: "inbox",
        exchange_id: joined.exchange_id,
        after_sequence: 0,
      })) as { entries: Array<{ delivery_id: string; sequence: number; kind: string }>; next_after_sequence: number | null };
      expect(page.entries.map((e) => [e.delivery_id, e.sequence, e.kind])).toEqual([
        [r1.delivery_id, 1, "request"],
        [r3.delivery_id, 3, "clarify"],
      ]);
      expect(page.next_after_sequence).toBeNull();
    } finally {
      h.close();
    }
  });
});
