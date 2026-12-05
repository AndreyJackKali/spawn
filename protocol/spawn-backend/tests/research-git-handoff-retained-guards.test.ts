import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchGitHandoff, nativeResearchGitHandoff } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (data: string | Uint8Array) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

const principal = { owner_id: "owner-b", project_id: "proj-b" };
const author = { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" };
const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 1 };
const assignment = { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" };
const fileBytes = new TextEncoder().encode("hello git handoff\n");
const source = {
  kind: "git",
  repo_ref: "repo-1",
  base: "1".repeat(40),
  commit: "2".repeat(40),
  tree: "3".repeat(40),
  files: [{ path: "notes.txt", sha256: sha256(fileBytes), size_bytes: fileBytes.byteLength }],
};
const ref = sha256("selection");
const selection = {
  ref,
  epoch: 1,
  state: "active",
  assignment,
  candidate_sha256: sha256("candidate"),
  author,
  recipient: { owner_id: recipient.owner_id, project_id: recipient.project_id, room_id: recipient.room_id },
  source,
  policy_sha256: sha256("policy"),
  expires_at_ms: 50_000,
  retain_until_ms: 50_000,
};
const manifest = {
  version: "spawn.research.git-snapshot.v1",
  selection_ref: ref,
  selection_epoch: 1,
  assignment,
  candidate_sha256: selection.candidate_sha256,
  author,
  recipient: selection.recipient,
  source,
  policy_sha256: selection.policy_sha256,
  retain_until_ms: selection.retain_until_ms,
};
const snapshot = sha256(wire.canonicalJson(manifest));

function runNativeRead(storedManifest: string, chunkValue: unknown = fileBytes) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  sql.exec(
    "CREATE TABLE research_git_snapshots_v1(ref TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL,snapshot TEXT,manifest TEXT)",
  );
  sql.exec(
    "CREATE TABLE research_git_chunks_v1(ref TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(ref,path,position))",
  );
  sql.exec(
    "INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)",
    ref,
    principal.owner_id,
    principal.project_id,
    selection.retain_until_ms,
    snapshot,
    storedManifest,
  );
  sql.exec("INSERT INTO research_git_chunks_v1 VALUES(?,?,?,?)", ref, "notes.txt", 0, chunkValue);
  const authority = { assertSqlAuthority: () => {}, principal };
  const host = {
    sql,
    workspace: { ...authority, nowTimestamp: () => 1000, readWithSession: (_b: unknown, fn: () => unknown) => fn() },
    rooms: {
      ...authority,
      get: () => ({
        project_id: principal.project_id,
        room_id: recipient.room_id,
        revision: recipient.revision,
        kind: "research",
        visibility: "public",
        privacy: false,
        workspace_access_policy: "members",
      }),
    },
    wire,
    hash: (s: string) => sha256(s),
    hashBytes: (b: Uint8Array) => sha256(b),
    availableRepo: { author, source, open: () => { throw Error("not opened on read"); } },
    pullConsent: async () => selection,
    scheduleCleanup: async () => {},
  };
  return nativeResearchGitHandoff(
    host,
    { scope: principal },
    { operation: "read", spec: { author, recipient, source } },
  ).finally(() => db.close());
}

describe("research-git-handoff retained manifest and chunk integrity guards", () => {
  it("reports non-canonical retained manifest objects as RESEARCH_GIT_RETAINED instead of RESEARCH_INVALID", async () => {
    const handoff = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256,
      hashBytes: sha256,
      resolveSelection: () => selection,
      resolveRead: () => ({
        ref,
        epoch: 1,
        state: "active",
        assignment,
        candidate_sha256: selection.candidate_sha256,
        recipient: selection.recipient,
        snapshot_sha256: snapshot,
        expires_at_ms: 50_000,
      }),
      retained: {
        get: async () => ({
          manifest: { ...manifest, retain_until_ms: 1.5 },
          files: [{ path: "notes.txt", bytes: fileBytes }],
        }),
        putIfAbsent: async () => {},
      },
      now: () => 1000,
    });

    await expect(handoff.read(ref, 1, {})).rejects.toThrow("RESEARCH_GIT_RETAINED");
  });

  it("captures raw.manifest once before hashing so an alternating getter cannot swap the returned manifest", async () => {
    const tamperedFileBytes = new TextEncoder().encode("tampered payload!");
    const tamperedSource = {
      ...source,
      files: [{ path: "notes.txt", sha256: sha256(tamperedFileBytes), size_bytes: tamperedFileBytes.byteLength }],
    };
    const tamperedManifest = {
      ...manifest,
      author: { owner_id: "owner-evil", project_id: "project-evil", room_id: "room-evil" },
      source: tamperedSource,
      retain_until_ms: 9999999,
    };
    let manifestReads = 0;
    const alternatingRecord = {
      get manifest() {
        manifestReads += 1;
        return manifestReads === 1 ? manifest : tamperedManifest;
      },
      files: [{ path: "notes.txt", bytes: tamperedFileBytes }],
    };
    const handoff = new ResearchGitHandoff({
      wire,
      hashCanonical: (s: string) => sha256(s),
      hashBytes: (b: Uint8Array) => sha256(b),
      resolveSelection: () => selection,
      resolveRead: () => ({
        ref,
        epoch: 1,
        state: "active",
        assignment: selection.assignment,
        candidate_sha256: selection.candidate_sha256,
        recipient: selection.recipient,
        snapshot_sha256: snapshot,
        expires_at_ms: 5000,
      }),
      readRevision: async () => {
        throw Error("unexpected readRevision");
      },
      retained: {
        get: async () => alternatingRecord,
        putIfAbsent: async () => {},
      },
      now: () => 1000,
    });

    // Because raw.manifest is read once and hashed/copied from that exact value,
    // tamperedFileBytes fail against the hashed manifest's source digest.
    await expect(handoff.read(ref, 1, {})).rejects.toThrow("RESEARCH_GIT_BYTES");
    expect(manifestReads).toBe(1);
  });

  it("reports a retained JSON object with missing or malformed source as RESEARCH_GIT_RETAINED", async () => {
    for (const stored of ["{}", JSON.stringify({ source: { kind: "git" } })]) {
      await expect(runNativeRead(stored)).rejects.toThrow("RESEARCH_GIT_RETAINED");
    }
  });

  it("refuses non-binary chunk rows with RESEARCH_GIT_BYTES instead of synthesizing zero-filled buffers", async () => {
    // An integer matching size_bytes caused `new Uint8Array(18)` to fabricate 18 zero bytes.
    const zeroBytes = new Uint8Array(fileBytes.byteLength);
    const zeroSource = {
      ...source,
      files: [{ path: "notes.txt", sha256: sha256(zeroBytes), size_bytes: zeroBytes.byteLength }],
    };
    const zeroSelection = { ...selection, source: zeroSource };
    const zeroManifest = { ...manifest, source: zeroSource };
    const zeroSnapshot = sha256(wire.canonicalJson(zeroManifest));

    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      sql.exec(
        "CREATE TABLE research_git_snapshots_v1(ref TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL,snapshot TEXT,manifest TEXT)",
      );
      sql.exec(
        "CREATE TABLE research_git_chunks_v1(ref TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(ref,path,position))",
      );
      sql.exec(
        "INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)",
        ref,
        principal.owner_id,
        principal.project_id,
        zeroSelection.retain_until_ms,
        zeroSnapshot,
        wire.canonicalJson(zeroManifest),
      );
      // Corrupt SQLite chunk stored as INTEGER equal to file byteLength instead of BLOB.
      sql.exec("INSERT INTO research_git_chunks_v1 VALUES(?,?,?,?)", ref, "notes.txt", 0, zeroBytes.byteLength);
      const authority = { assertSqlAuthority: () => {}, principal };
      const host = {
        sql,
        workspace: { ...authority, nowTimestamp: () => 1000, readWithSession: (_b: unknown, fn: () => unknown) => fn() },
        rooms: {
          ...authority,
          get: () => ({
            project_id: principal.project_id,
            room_id: recipient.room_id,
            revision: recipient.revision,
            kind: "research",
            visibility: "public",
            privacy: false,
            workspace_access_policy: "members",
          }),
        },
        wire,
        hash: (s: string) => sha256(s),
        hashBytes: (b: Uint8Array) => sha256(b),
        availableRepo: { author, source: zeroSource, open: () => { throw Error("not opened on read"); } },
        pullConsent: async () => zeroSelection,
        scheduleCleanup: async () => {},
      };
      await expect(
        nativeResearchGitHandoff(
          host,
          { scope: principal },
          { operation: "read", spec: { author, recipient, source: zeroSource } },
        ),
      ).rejects.toThrow("RESEARCH_GIT_BYTES");
    } finally {
      db.close();
    }
  });
});
