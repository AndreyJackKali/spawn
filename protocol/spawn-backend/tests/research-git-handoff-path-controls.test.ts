import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped ESM helper module
import { ResearchGitHandoff, researchGitConsent } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const hash = (data: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}` as const;

const FILE_BYTES = new TextEncoder().encode("fixture\n");
const FILE_SHA256 = hash(FILE_BYTES);
const GIT = "1".repeat(40);

// Mirror research-exchange freshPath controls on main: bidi controls, C1
// controls, and line-separator characters let a selected file spoof another
// extension or corrupt logs. Matching main keeps candidate admission and Git
// handoff capture aligned; U+200B, U+2060-U+2065, U+206A-U+206F, and U+FEFF
// remain coupled to research-exchange (see #7642). Retained reads keep
// retainedPath, and ZWJ/ZWNJ stay allowed for emoji and script shaping.
const SPOOFING = [
  "notes/evil\u202Etxt.exe",
  "notes/a\u202Ab.txt",
  "notes/a\u2066b.txt",
  "notes/a\u061Cb.txt",
  "notes/a\u200Eb.txt",
  "notes/a\u200Fb.txt",
  "notes/a\u2028b.txt",
  "notes/a\u2029b.txt",
  "notes/a\u0085b.txt",
  "notes/a\u009Fb.txt",
];

function makeFixture(paths: string[]) {
  const author = { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" };
  const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" };
  const assignment = { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" };
  const files = paths.map((path) => ({ path, bytes: FILE_BYTES }));
  const source = {
    kind: "git",
    repo_ref: "repo-1",
    base: GIT,
    commit: GIT,
    tree: GIT,
    files: paths.map((path) => ({ path, sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength })),
  };
  const root = {
    exchange_id: hash("exchange"),
    acceptance_sha256: hash("accepted"),
    assignment,
    author: { ...author, revision: 1 },
    recipient: { ...recipient, revision: 1 },
    expires_at_ms: 50_000,
    active: true,
  };
  const spec = {
    version: "spawn.research.git-grant.v1",
    exchange_id: root.exchange_id,
    assignment,
    author: root.author,
    recipient: root.recipient,
    candidate_sha256: hash("candidate"),
    source,
    expires_at_ms: 40_000,
  };
  const ref = hash(wire.canonicalJson([spec, root.acceptance_sha256]));
  const selection = {
    ref,
    epoch: 1,
    state: "active",
    assignment,
    candidate_sha256: spec.candidate_sha256,
    author,
    recipient,
    source,
    policy_sha256: root.acceptance_sha256,
    expires_at_ms: 40_000,
    retain_until_ms: 40_000,
  };
  const manifest = {
    version: "spawn.research.git-snapshot.v1",
    selection_ref: ref,
    selection_epoch: 1,
    assignment,
    candidate_sha256: spec.candidate_sha256,
    author,
    recipient,
    source,
    policy_sha256: root.acceptance_sha256,
    retain_until_ms: 40_000,
  };
  const snapshot = hash(wire.canonicalJson(manifest));
  return { author, recipient, root, spec, selection, manifest, snapshot, source, files };
}

function makeHandoff(f: ReturnType<typeof makeFixture>, retainedRecord: unknown = null) {
  const store = new Map<string, unknown>();
  if (retainedRecord !== null) {
    store.set(f.snapshot, retainedRecord);
  }
  return new ResearchGitHandoff({
    wire,
    hashCanonical: hash,
    hashBytes: hash,
    now: () => 1000,
    resolveSelection: () => f.selection,
    resolveRead: () =>
      retainedRecord === null
        ? null
        : {
            ref: f.selection.ref,
            epoch: 1,
            state: "active",
            assignment: f.selection.assignment,
            candidate_sha256: f.selection.candidate_sha256,
            recipient: f.recipient,
            snapshot_sha256: f.snapshot,
            expires_at_ms: 40_000,
          },
    retained: {
      get: async (k: string) => store.get(k) ?? null,
      putIfAbsent: async (k: string, v: unknown) => {
        if (!store.has(k)) store.set(k, v);
      },
    },
    readRevision: async () => ({
      repo_ref: "repo-1",
      base: GIT,
      commit: GIT,
      tree: GIT,
      ancestor_verified: true,
      files: f.files.map((file) => ({ path: file.path, mode: "100644", bytes: file.bytes })),
    }),
  });
}

function candidateEnvelope(paths: string[]) {
  const digest = hash("fixture");
  const payload = {
    kind: "candidate",
    candidate: {
      candidate_id: "cand-1",
      revision: 1,
      parent_sha256: null,
      statement_sha256: digest,
      producer_ref: "producer-1",
      source: {
        kind: "git",
        repo_ref: "repo-1",
        base: GIT,
        commit: GIT,
        tree: GIT,
        files: paths.map((path) => ({ path, sha256: digest, size_bytes: 10 })),
      },
      checker_policy_sha256: digest,
      supporting_evidence: [],
    },
  };
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    source: { room_ref: "room-a", project_ref: "proj-a" },
    target: { room_ref: "room-b", project_ref: "proj-b" },
    actor: { principal_ref: "owner-a", installation_ref: null, agent_ref: null },
    message_id: "msg-2",
    thread_id: "thread-1",
    sequence: 2,
    reply_to: "msg-1",
    original_key: "msg-2",
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "decision-1",
      policy_sha256: digest,
      purpose: "research",
      recipient: { room_ref: "room-b", project_ref: "proj-b" },
    },
    expires_at_ms: 40_000,
    payload,
    payload_sha256: hash(wire.canonicalJson(payload)),
  };
}

describe("research-git-handoff fresh selected path controls", () => {
  it("refuses bidi, C1, and line-separator chars on fresh capture matching exchange admission", async () => {
    for (const badPath of SPOOFING) {
      expect(() => wire.parseEnvelope(candidateEnvelope([badPath])), badPath).toThrow(
        "RESEARCH_INVALID",
      );
      const f = makeFixture([badPath]);
      const handoff = makeHandoff(f);
      await expect(handoff.capture(f.selection.ref, 1, {}), badPath).rejects.toThrow(
        "RESEARCH_GIT_SOURCE",
      );
    }
  });

  it("keeps Thai U+200B filenames aligned between candidate admission and capture", async () => {
    const paths = ["notes/\u0E1A\u0E17\u200B\u0E2A\u0E23\u0E38\u0E1B.md"];
    expect(wire.parseEnvelope(candidateEnvelope(paths)).payload).toMatchObject({
      kind: "candidate",
      candidate: { source: { files: [{ path: paths[0] }] } },
    });
    const f = makeFixture(paths);
    await expect(makeHandoff(f).capture(f.selection.ref, 1, {})).resolves.toMatchObject({
      candidate_sha256: f.selection.candidate_sha256,
    });
  });

  it("keeps retained reads and consent reads working while refusing fresh consent offers", async () => {
    for (const badPath of SPOOFING) {
      const f = makeFixture([badPath]);
      const handoff = makeHandoff(f, { manifest: f.manifest, files: f.files });
      await expect(handoff.read(f.selection.ref, 1, {}), badPath).resolves.toMatchObject({
        snapshot_sha256: f.snapshot,
      });

      const db = new DatabaseSync(":memory:");
      try {
        const sql = { exec: (q: string, ...args: unknown[]) => db.prepare(q).all(...(args as never[])) };
        db.exec(
          "CREATE TABLE research_git_consents_v1(exchange_id TEXT PRIMARY KEY,ref TEXT NOT NULL UNIQUE,recipient TEXT NOT NULL,expires INTEGER NOT NULL,offered INTEGER NOT NULL,accepted INTEGER NOT NULL,revoked INTEGER NOT NULL)",
        );
        const context = {
          sql,
          canonicalJson: wire.canonicalJson,
          hash,
          now: () => 1000,
          principal: f.recipient,
          root: f.root,
        };
        expect(
          () => researchGitConsent({ ...context, principal: f.author }, { operation: "offer", spec: f.spec }),
          badPath,
        ).toThrow("RESEARCH_GIT_SOURCE");
        db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,1,1,0)").run(
          f.root.exchange_id,
          f.selection.ref,
          wire.canonicalJson(f.spec.recipient),
          f.spec.expires_at_ms,
        );
        expect(researchGitConsent(context, { operation: "read", spec: f.spec })).toEqual(f.selection);
      } finally {
        db.close();
      }
    }
  });

  it("still accepts ordinary, ZWJ, and ZWNJ filenames on fresh capture", async () => {
    for (const goodPath of [
      "notes/report.txt",
      "notes/family-\u{1F468}\u200D\u{1F469}.txt",
      "notes/\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645.txt",
    ]) {
      const f = makeFixture([goodPath]);
      const handoff = makeHandoff(f);
      await expect(handoff.capture(f.selection.ref, 1, {}), goodPath).resolves.toMatchObject({
        candidate_sha256: f.selection.candidate_sha256,
      });
    }
  });
});
