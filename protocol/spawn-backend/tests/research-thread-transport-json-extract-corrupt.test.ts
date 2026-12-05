import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as wire from "../src/core/research-exchange.mjs";
import { ResearchThreadTransport } from "../src/core/research-thread-transport.mjs";

const sha256 = (s: string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;

const source = { project_ref: "proj-a", room_ref: "room-a" };
const target = { project_ref: "proj-b", room_ref: "room-b" };

function makeEnvelope(
  opts: {
    threadId?: string;
    sequence: number;
    replyTo: string | null;
    from?: typeof source;
    to?: typeof target;
    purpose?: "research" | "specialist" | "review";
    payload: Record<string, unknown>;
  },
) {
  const from = opts.from ?? source;
  const to = opts.to ?? target;
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    source: from,
    target: to,
    actor: { principal_ref: "actor-a", installation_ref: null, agent_ref: null },
    message_id: `msg-${opts.threadId ?? "thread-1"}-${opts.sequence}`,
    thread_id: opts.threadId ?? "thread-1",
    reply_to: opts.replyTo,
    sequence: opts.sequence,
    original_key: `orig-${opts.threadId ?? "thread-1"}-${opts.sequence}`,
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "dec-1",
      policy_sha256: sha256("pol-1"),
      purpose: opts.purpose ?? "research",
      recipient: to,
    },
    expires_at_ms: 1_000_000,
    payload: opts.payload,
    payload_sha256: sha256(wire.canonicalJson(opts.payload)),
  };
}

function makeTransport(scope = source) {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])),
  };
  const transport = new ResearchThreadTransport(
    sql as never,
    <T>(fn: () => T) => fn(),
    scope,
    wire,
    sha256,
    () => true,
    () => 1000,
  );
  return { db, transport };
}

describe("research-thread-transport json_extract corruption guards", () => {
  it("reports RESEARCH_PACKET instead of SqliteError when receive() sees a damaged prior inbox packet", () => {
    const sender = makeTransport(source);
    const recipient = makeTransport(target);
    try {
      const req = makeEnvelope({
        sequence: 1,
        replyTo: null,
        payload: {
          kind: "request",
          purpose: "research",
          question_sha256: sha256("q1"),
          input: null,
          capability: null,
          budget: {
            mode: "external_self",
            payer_ref: "payer-1",
            cap_micro_usd: null,
            authorization_ref: null,
          },
          parent_thread: null,
        },
      });
      sender.transport.append(req, "sub");
      const p1 = sender.transport.next("sub")!;
      const ack1 = recipient.transport.receive(p1, "sub");
      sender.transport.acknowledge(ack1, "sub");

      const clarify = makeEnvelope({
        sequence: 2,
        replyTo: req.message_id,
        payload: { kind: "clarify", text: "Follow-up" },
      });
      sender.transport.append(clarify, "sub");
      const p2 = sender.transport.next("sub")!;

      recipient.db
        .prepare("UPDATE research_inbox_v1 SET packet=? WHERE id=?")
        .run("{not valid json", p1.delivery_id);

      expect(() => recipient.transport.receive(p2, "sub")).toThrow("RESEARCH_PACKET");
    } finally {
      sender.db.close();
      recipient.db.close();
    }
  });

  it("reports RESEARCH_THREAD_CORRUPT instead of SqliteError when specialist append() scans a damaged thread row", () => {
    const { db, transport } = makeTransport(source);
    try {
      const parent = makeEnvelope({
        threadId: "parent-1",
        sequence: 1,
        replyTo: null,
        payload: {
          kind: "request",
          purpose: "research",
          question_sha256: sha256("q1"),
          input: null,
          capability: null,
          budget: {
            mode: "external_self",
            payer_ref: "payer-1",
            cap_micro_usd: null,
            authorization_ref: null,
          },
          parent_thread: null,
        },
      });
      transport.append(parent, "sub");
      db.prepare("UPDATE research_thread_v1 SET body=? WHERE thread=?").run(
        "{not valid json",
        "parent-1",
      );

      const specialist = makeEnvelope({
        threadId: "child-1",
        sequence: 1,
        replyTo: null,
        purpose: "specialist",
        payload: {
          kind: "request",
          purpose: "specialist",
          question_sha256: sha256("q-spec"),
          input: null,
          capability: {
            capability_id: "cap-1",
            revision: 1,
            descriptor_sha256: sha256("cap-desc"),
          },
          budget: {
            mode: "external_self",
            payer_ref: "payer-1",
            cap_micro_usd: null,
            authorization_ref: null,
          },
          parent_thread: "parent-1",
        },
      });

      expect(() => transport.append(specialist, "sub")).toThrow(
        "RESEARCH_THREAD_CORRUPT",
      );
    } finally {
      db.close();
    }
  });

  it("reports RESEARCH_PACKET instead of SqliteError when review_request append() scans a damaged outbox packet", () => {
    const { db, transport } = makeTransport(source);
    try {
      const req = makeEnvelope({
        threadId: "rev-1",
        sequence: 1,
        replyTo: null,
        purpose: "review",
        payload: {
          kind: "request",
          purpose: "review",
          question_sha256: sha256("q-rev"),
          input: {
            kind: "file",
            manifest_ref: "m1",
            manifest_sha256: sha256("m1"),
            artifact_ref: "a1",
            sha256: sha256("a1"),
            size_bytes: 16,
          },
          capability: null,
          budget: {
            mode: "external_self",
            payer_ref: "payer-1",
            cap_micro_usd: null,
            authorization_ref: null,
          },
          parent_thread: null,
        },
      });
      transport.append(req, "sub");
      const p1 = transport.next("sub")!;
      transport.acknowledge(
        { delivery_id: p1.delivery_id, envelope_sha256: p1.envelope_sha256 },
        "sub",
      );

      const accept = makeEnvelope({
        threadId: "rev-1",
        sequence: 2,
        replyTo: req.message_id,
        from: target,
        to: source,
        purpose: "review",
        payload: { kind: "accept", reason: "Ready" },
      });
      transport.append(accept, "sub");
      const p2 = transport.next("sub")!;
      transport.acknowledge(
        { delivery_id: p2.delivery_id, envelope_sha256: p2.envelope_sha256 },
        "sub",
      );

      db.prepare("UPDATE research_outbox_v1 SET packet=? WHERE id=?").run(
        "{not valid json",
        p1.delivery_id,
      );

      const reviewReq = makeEnvelope({
        threadId: "rev-1",
        sequence: 3,
        replyTo: accept.message_id,
        from: source,
        to: target,
        purpose: "review",
        payload: {
          kind: "review_request",
          candidate_sha256: sha256("cand-1"),
        },
      });

      expect(() => transport.append(reviewReq, "sub")).toThrow("RESEARCH_PACKET");
    } finally {
      db.close();
    }
  });
});
