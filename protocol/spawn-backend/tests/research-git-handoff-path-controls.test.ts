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

// Mirror research-exchange freshPath controls: bidi, zero-width/format, C1,
// and line-separator characters let a selected file spoof another extension
// or create visually identical duplicates. Retained reads keep retainedPath,
// and ZWJ/ZWNJ stay allowed for emoji and script shaping.
const SPOOFING = [
  "notes/evil\u202Etxt.exe",
  "notes/a\u202Ab.txt",
  "notes/a\u2066b.txt",
  "notes/a\u061Cb.txt",
  "notes/a\u200Bb.txt",
  "notes/a\u200Eb.txt",
  "notes/a\u200Fb.txt",
  "notes/a\u2028b.txt",
  "notes/a\u2029b.txt",
  "notes/a\u2060b.txt",
  "notes/a\u2065b.txt",
  "notes/a\u206Ab.txt",
  "notes/a\u206Fb.txt",
  "notes/a\uFEFFb.txt",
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

describe("research-git-handoff fresh selected path controls", () => {
  it("refuses bidi, zero-width/format, C1, and line-separator chars on fresh capture", async () => {
    for (const badPath of SPOOFING) {
      const f = makeFixture([badPath]);
      const handoff = makeHandoff(f);
      await expect(handoff.capture(f.selection.ref, 1, {}), badPath).rejects.toThrow(
        "RESEARCH_GIT_SOURCE",
      );
    }
  });

  it("refuses visually identical zero-width duplicate pairs on fresh capture while keeping retained reads", async () => {
    const pair = ["notes/report.txt", "notes/report\u200B.txt"];
    const f = makeFixture(pair);
    const handoff = makeHandoff(f, { manifest: f.manifest, files: f.files });
    await expect(handoff.capture(f.selection.ref, 1, {})).rejects.toThrow("RESEARCH_GIT_SOURCE");
    await expect(handoff.read(f.selection.ref, 1, {})).resolves.toMatchObject({
      snapshot_sha256: f.snapshot,
      source: f.source,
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
