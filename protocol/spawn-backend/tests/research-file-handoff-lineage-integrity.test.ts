import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchFileHandoff } from "../src/core/research-file-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");

const assignment = { agenda_id: "agenda", question_id: "question", assignment_id: "research" };
const endpoint = { room_ref: "ref-a", project_ref: "ref-project-a" };
const target = { room_ref: "ref-m", project_ref: "ref-project-m" };
const actor = { principal_ref: "ref-owner-a", installation_ref: "ref-install-a", agent_ref: "ref-agent-a" };
const author = {
  owner_id: "owner-a",
  project_id: "project-a",
  room_id: "a",
  agent_id: "agent-a",
  installation_id: "install-a",
  installation_epoch: 1,
  endpoint,
  actor,
};
const source = {
  kind: "file" as const,
  manifest_ref: "manifest-one",
  manifest_sha256: sha256("manifest"),
  artifact_ref: "artifact-one",
  sha256: sha256("bytes"),
  size_bytes: 12,
};
const selection = { job_id: "job-one", upload_id: "upload-one" };
const descriptor = { name: "proof.lean", media_type: "text/plain", size_bytes: 12, sha256: "0".repeat(64) };

function makePacket(revision = 1, parent: string | null = null) {
  const candidate = {
    candidate_id: "proof",
    revision,
    parent_sha256: parent,
    statement_sha256: sha256("statement"),
    producer_ref: actor.agent_ref,
    source,
    checker_policy_sha256: sha256("policy"),
    supporting_evidence: [],
  };
  const payload = { kind: revision === 1 ? "candidate" : "correction", candidate };
  const envelope = {
    version: wire.VERSION,
    assignment,
    source: endpoint,
    target,
    actor,
    message_id: "msg-" + revision,
    thread_id: "thread-1",
    reply_to: "msg-0",
    sequence: revision + 1,
    original_key: "orig-" + revision,
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "dec-1",
      policy_sha256: sha256("disc-policy"),
      purpose: "research",
      recipient: target,
    },
    expires_at_ms: 10_000,
    payload,
    payload_sha256: sha256(wire.canonicalJson(payload)),
  };
  return {
    envelope,
    envelope_sha256: sha256(wire.canonicalJson(envelope)),
    candidate_sha256: sha256(wire.canonicalJson(candidate)),
  };
}

function makeHandoff() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const handoff = new ResearchFileHandoff(
    sql,
    <T>(fn: () => T) => fn(),
    "main-research",
    wire,
    sha256,
    { inspect: () => ({ job_id: selection.job_id, upload_id: selection.upload_id, descriptor }) },
    {
      authorizeRecord: () => ({ author, selection, source }),
      authorizeSupport: () => true,
    },
    () => 1000,
  );
  return { db, handoff };
}

describe("research-file-handoff stored lineage integrity", () => {
  it("refuses chaining a correction onto a tampered stored parent whose candidate body no longer hashes to digest", () => {
    const { db, handoff } = makeHandoff();
    try {
      const first = makePacket(1, null);
      expect(handoff.register(first, "a")).toEqual({ candidate_sha256: first.candidate_sha256, revision: 1 });

      const row = db.prepare("SELECT body FROM research_file_candidates_v1 WHERE digest=?").get(first.candidate_sha256) as {
        body: string;
      };
      const tampered = JSON.parse(row.body);
      tampered.candidate.source.size_bytes = 999;
      db.prepare("UPDATE research_file_candidates_v1 SET body=? WHERE digest=?").run(
        JSON.stringify(tampered),
        first.candidate_sha256,
      );

      const second = makePacket(2, first.candidate_sha256);
      expect(() => handoff.register(second, "a")).toThrow(/^RESEARCH_FILE_DENIED$/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM research_file_candidates_v1").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("refuses chaining a correction when the stored revision column disagrees with body.candidate.revision", () => {
    const { db, handoff } = makeHandoff();
    try {
      const first = makePacket(1, null);
      handoff.register(first, "a");
      db.prepare("UPDATE research_file_candidates_v1 SET revision=9 WHERE digest=?").run(first.candidate_sha256);

      const second = makePacket(2, first.candidate_sha256);
      expect(() => handoff.register(second, "a")).toThrow(/^RESEARCH_FILE_DENIED$/);
      expect(db.prepare("SELECT COUNT(*) AS n FROM research_file_candidates_v1").get()).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });

  it("maps non-canonical stored candidate rows during replay lookup to RESEARCH_FILE_DENIED instead of RESEARCH_INVALID", () => {
    const { db, handoff } = makeHandoff();
    try {
      const first = makePacket(1, null);
      handoff.register(first, "a");

      const row = db.prepare("SELECT body FROM research_file_candidates_v1 WHERE digest=?").get(first.candidate_sha256) as {
        body: string;
      };
      const tampered = JSON.parse(row.body);
      tampered.candidate = { "bad key": 1.5 };
      db.prepare("UPDATE research_file_candidates_v1 SET body=? WHERE digest=?").run(
        JSON.stringify(tampered),
        first.candidate_sha256,
      );

      expect(() => handoff.register(first, "a")).toThrow(/^RESEARCH_FILE_DENIED$/);
    } finally {
      db.close();
    }
  });

  it("maps non-canonical stored descriptor, author, or selection fields during replay to RESEARCH_FILE_DENIED instead of RESEARCH_INVALID", () => {
    for (const field of ["descriptor", "author", "selection"] as const) {
      const { db, handoff } = makeHandoff();
      try {
        const first = makePacket(1, null);
        handoff.register(first, "a");

        const row = db.prepare("SELECT body FROM research_file_candidates_v1 WHERE digest=?").get(first.candidate_sha256) as {
          body: string;
        };
        const tampered = JSON.parse(row.body);
        tampered[field] = { "bad key": 1.5 };
        db.prepare("UPDATE research_file_candidates_v1 SET body=? WHERE digest=?").run(
          JSON.stringify(tampered),
          first.candidate_sha256,
        );

        expect(() => handoff.register(first, "a")).toThrow(/^RESEARCH_FILE_DENIED$/);
      } finally {
        db.close();
      }
    }
  });

  it("still accepts a sound correction chained onto an intact stored parent", () => {
    const { db, handoff } = makeHandoff();
    try {
      const first = makePacket(1, null);
      expect(handoff.register(first, "a")).toEqual({ candidate_sha256: first.candidate_sha256, revision: 1 });
      const second = makePacket(2, first.candidate_sha256);
      expect(handoff.register(second, "a")).toEqual({ candidate_sha256: second.candidate_sha256, revision: 2 });
    } finally {
      db.close();
    }
  });
});
