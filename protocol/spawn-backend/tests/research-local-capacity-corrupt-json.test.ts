import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { indexLocalResearchDelivery, localResearchCapacity, prepareLocalResearchCapacity } from "../src/core/research-local-capacity.mjs";

function makeTransportDb() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  db.exec(`
    CREATE TABLE research_outbox_v1(ns TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, packet TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL);
    CREATE TABLE research_inbox_v1(ns TEXT NOT NULL, coordinator TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, packet TEXT NOT NULL);
    CREATE TABLE research_thread_v1(ns TEXT NOT NULL, thread TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE research_workspace_consents_v1(ns TEXT NOT NULL, ref TEXT NOT NULL, decision TEXT NOT NULL, body TEXT NOT NULL);
  `);
  return { db, sql };
}

function validRecords(coordinator: string, target: string, thread: string, id: string, expiry: number) {
  const ref = `grant-${id}`;
  const decision = `decision-${id}`;
  const envelope = {
    thread_id: thread,
    expires_at_ms: expiry,
    grant: { ref },
    disclosure: { decision_ref: decision },
  };
  const packet = JSON.stringify({ delivery_id: id, envelope_sha256: id, envelope });
  const consent = JSON.stringify({
    envelope_sha256: id,
    grant: {
      coordinator: { project_ref: "p", room_ref: "coord" },
      thread_id: thread,
      expires_at_ms: expiry,
    },
    disclosure: { expires_at_ms: expiry },
  });
  return { ref, decision, packet, consent };
}

describe("research-local-capacity malformed stored JSON handling", () => {
  it("retains unmatched outbox/inbox/consent slots during backfill when stored JSON is damaged", () => {
    const coordinator = '["p","coord"]';
    const target = '["p","r"]';
    const expiry = 2000;
    const scopes = [
      ["outbox", coordinator],
      ["inbox", target],
      ["consent", "ws"],
    ];

    // 1. Damaged outbox packet JSON
    {
      const { db, sql } = makeTransportDb();
      try {
        db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)").run(coordinator, "t1", '{"state":"decline"}');
        db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
          .run(coordinator, "bad-out", "t1", 1, target, "{corrupt-packet", "delivered", 1);
        db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)")
          .run(target, coordinator, "bad-out", "t1", 1, "{corrupt-packet");
        expect(() => prepareLocalResearchCapacity(sql, scopes)).not.toThrow();
        expect(localResearchCapacity(sql, "outbox", coordinator, expiry)).toBe(1);
        expect(localResearchCapacity(sql, "inbox", target, expiry)).toBe(1);
      } finally {
        db.close();
      }
    }

    // 2. Damaged thread body JSON
    {
      const { db, sql } = makeTransportDb();
      try {
        const rec = validRecords(coordinator, target, "t2", "d2", expiry);
        db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)").run(coordinator, "t2", "{corrupt-thread");
        db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
          .run(coordinator, "d2", "t2", 1, target, rec.packet, "delivered", 1);
        db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)")
          .run(target, coordinator, "d2", "t2", 1, rec.packet);
        db.prepare("INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)")
          .run("ws", rec.ref, rec.decision, rec.consent);
        expect(() => prepareLocalResearchCapacity(sql, scopes)).not.toThrow();
        expect(localResearchCapacity(sql, "outbox", coordinator, expiry)).toBe(1);
        expect(localResearchCapacity(sql, "inbox", target, expiry)).toBe(1);
        expect(localResearchCapacity(sql, "consent", "ws", expiry)).toBe(1);
      } finally {
        db.close();
      }
    }

    // 3. Damaged consent body JSON
    {
      const { db, sql } = makeTransportDb();
      try {
        const rec = validRecords(coordinator, target, "t3", "d3", expiry);
        db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)").run(coordinator, "t3", '{"state":"decline"}');
        db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
          .run(coordinator, "d3", "t3", 1, target, rec.packet, "delivered", 1);
        db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)")
          .run(target, coordinator, "d3", "t3", 1, rec.packet);
        db.prepare("INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)")
          .run("ws", rec.ref, rec.decision, "{corrupt-consent");
        expect(() => prepareLocalResearchCapacity(sql, scopes)).not.toThrow();
        expect(localResearchCapacity(sql, "outbox", coordinator, expiry)).toBe(0);
        expect(localResearchCapacity(sql, "inbox", target, expiry)).toBe(0);
        expect(localResearchCapacity(sql, "consent", "ws", expiry)).toBe(1);
      } finally {
        db.close();
      }
    }
  });

  it("retains slots without throwing raw SQLite malformed JSON during terminal indexing when thread or consent body is damaged", () => {
    const coordinator = '["p","coord"]';
    const target = '["p","r"]';
    const expiry = 2000;
    const { db, sql } = makeTransportDb();
    try {
      prepareLocalResearchCapacity(sql, [
        ["outbox", coordinator],
        ["inbox", target],
        ["consent", "ws"],
      ]);
      const rec = validRecords(coordinator, target, "t4", "d4", expiry);
      db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)").run(coordinator, "t4", "{corrupt-thread");
      db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
        .run(coordinator, "d4", "t4", 1, target, rec.packet, "delivered", 1);
      db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)")
        .run(target, coordinator, "d4", "t4", 1, rec.packet);
      db.prepare("INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)")
        .run("ws", rec.ref, rec.decision, "{corrupt-consent");

      expect(() =>
        indexLocalResearchDelivery(sql, "ws", coordinator, { envelope: { thread_id: "t4" } }, true),
      ).not.toThrow();
      expect(localResearchCapacity(sql, "outbox", coordinator, expiry)).toBe(1);
      expect(localResearchCapacity(sql, "inbox", target, expiry)).toBe(1);
      expect(localResearchCapacity(sql, "consent", "ws", expiry)).toBe(1);
    } finally {
      db.close();
    }
  });
});
