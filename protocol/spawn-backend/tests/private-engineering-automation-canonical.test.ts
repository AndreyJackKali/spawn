import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/core/research-exchange.mjs";
// @ts-expect-error -- untyped ESM module
import { ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA, planAutomaticReview } from "../src/core/private-engineering-automation.mjs";

const hash = (text: string) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const HEX = "a".repeat(64);
const GIT = "b".repeat(40);

function makeFixture() {
  const coordinator = {
    owner_id: "coord_owner",
    project_id: "coord_proj",
    room_id: "coord_room",
    installation_id: "coord_inst",
    bot_id: "coord_bot",
    client_id: "coord_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const executor = {
    owner_id: "eng_owner",
    project_id: "eng_proj",
    room_id: "eng_room",
    installation_id: "exec_inst",
    bot_id: "exec_bot",
    client_id: "exec_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const reviewer = {
    owner_id: "coord_owner",
    project_id: "coord_proj",
    room_id: "rev_room",
    room_revision: 1,
    installation_id: "rev_inst",
    bot_id: "rev_bot",
    client_id: "rev_client",
    grant_epoch: 1,
    room_policy_revision: 1,
  };
  const terms = {
    version: "spawn.private-engineering-coordination.v1",
    task_ref: "task_1",
    engineering: {
      owner_id: "eng_owner",
      project_id: "eng_proj",
      room_id: "eng_room",
      room_revision: 1,
    },
    coordinator,
    executor,
    repository: "org/repo",
    commit: GIT,
    brief_sha256: `sha256:${HEX}`,
    delivery_ms: 60_000,
    expires_at_ms: 200_000,
    review_verification: { entry_point: "scripts/check.mjs", node_version: "v24.0.0" },
    review_automation: {
      version: "spawn.private-engineering-review-automation.v1",
      reviewer,
      candidate_name: "candidate.json",
      candidate_schema: ENGINEERING_AUTOMATIC_CANDIDATE_SCHEMA,
      verdict_name: "verdict.json",
      delivery_ms: 60_000,
      release_verdict: true,
    },
  };
  const rootId = hash(canonicalJson(terms));
  const artifact = {
    upload_id: "up_1",
    descriptor: {
      name: "candidate.json",
      media_type: "text/plain",
      sha256: HEX,
      size_bytes: 128,
    },
  };
  const manifest = {
    version: 1,
    provenance_kind: "external_executor",
    job_id: "assign_1",
    installation_id: executor.installation_id,
    grant_epoch: executor.grant_epoch,
    lease_generation: 1,
    artifacts: [artifact],
  };
  const manifestHash = hash(canonicalJson(manifest)).slice(7);
  const original = { assignment_id: "assign_1", assignment_hash: HEX };
  const root = { id: rootId, state: "dispatched", terms, original };
  const source = {
    ...original,
    owner_id: executor.owner_id,
    project_id: executor.project_id,
    room_id: executor.room_id,
    installation_id: executor.installation_id,
    bot_id: executor.bot_id,
    grant_epoch: executor.grant_epoch,
    lease_generation: 1,
    state: "submitted",
    submission: { manifest_hash: manifestHash, manifest },
  };
  return { root, source };
}

describe("private-engineering-automation canonical, lease_generation, and original identity guards", () => {
  it("maps non-canonical root.terms to ENGINEERING_REVIEW_AUTOMATION_TERMS instead of leaking canonicalJson errors", () => {
    const { root, source } = makeFixture();
    (root.terms as Record<string, unknown>).non_canonical = 1.5;
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_TERMS");
  });

  it("maps non-canonical submission manifest to ENGINEERING_REVIEW_AUTOMATION_FILE instead of leaking canonicalJson errors", () => {
    const { root, source } = makeFixture();
    (source.submission.manifest as Record<string, unknown>).extra_float = 1.5;
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_FILE");
  });

  it("refuses missing or non-positive lease_generation even when source and manifest agree", () => {
    for (const badGen of [undefined, null, 0, -1, "1"]) {
      const { root, source } = makeFixture();
      (source as Record<string, unknown>).lease_generation = badGen;
      (source.submission.manifest as Record<string, unknown>).lease_generation = badGen;
      const jsonCanon = (v: unknown) => JSON.stringify(v);
      root.id = hash(jsonCanon(root.terms));
      source.submission.manifest_hash = hash(jsonCanon(source.submission.manifest)).slice(7);
      expect(() =>
        planAutomaticReview({
          root,
          source,
          selection: null,
          reviewAssignment: null,
          now: 100_000,
          hash,
          canonicalJson: jsonCanon,
        }),
      ).toThrow("ENGINEERING_REVIEW_AUTOMATION_FILE");
    }
  });

  it("refuses missing assignment_id or assignment_hash on root.original even when source matches undefined", () => {
    const { root, source } = makeFixture();
    root.original = { assignment_id: undefined as unknown as string, assignment_hash: HEX };
    (source as Record<string, unknown>).assignment_id = undefined;
    expect(() =>
      planAutomaticReview({
        root,
        source,
        selection: null,
        reviewAssignment: null,
        now: 100_000,
        hash,
        canonicalJson,
      }),
    ).toThrow("ENGINEERING_REVIEW_AUTOMATION_ORIGINAL");
  });

  it("canonicalizes and parses submission manifest once so an alternating artifacts getter or proxy cannot swap the selected pin", () => {
    const { root, source } = makeFixture();
    const hashedArtifacts = source.submission.manifest.artifacts;
    const tamperedSha = "f".repeat(64);
    const tamperedArtifacts = [
      {
        upload_id: "upload_evil",
        descriptor: {
          name: hashedArtifacts[0].descriptor.name,
          media_type: "text/plain",
          sha256: tamperedSha,
          size_bytes: 999,
        },
      },
    ];
    // Case 1: alternating getter with JSON.stringify canonicalizer
    let getterReads = 0;
    const manifestWithGetter = { ...source.submission.manifest };
    delete (manifestWithGetter as Record<string, unknown>).artifacts;
    Object.defineProperty(manifestWithGetter, "artifacts", {
      enumerable: true,
      get() {
        getterReads += 1;
        return getterReads <= 2 ? hashedArtifacts : tamperedArtifacts;
      },
    });
    const jsonCanon = (v: unknown) => JSON.stringify(v);
    const rootJson = { ...root, id: hash(jsonCanon(root.terms)) };
    const sourceJson = {
      ...source,
      submission: {
        manifest_hash: hash(jsonCanon(source.submission.manifest)).slice(7),
        manifest: manifestWithGetter as typeof source.submission.manifest,
      },
    };
    const plannedGetter = planAutomaticReview({
      root: rootJson,
      source: sourceJson,
      selection: null,
      reviewAssignment: null,
      now: 100_000,
      hash,
      canonicalJson: jsonCanon,
    }) as { state: string; command: { terms: { candidate: { upload_id: string; sha256: string; size_bytes: number } } } };

    expect(plannedGetter.state).toBe("action");
    expect(plannedGetter.command.terms.candidate.upload_id).toBe(hashedArtifacts[0].upload_id);
    expect(plannedGetter.command.terms.candidate.sha256).toBe("sha256:" + hashedArtifacts[0].descriptor.sha256);
    expect(plannedGetter.command.terms.candidate.size_bytes).toBe(hashedArtifacts[0].descriptor.size_bytes);
    expect(getterReads).toBe(1);

    // Case 2: changing Proxy with strict research-exchange canonicalJson
    let proxyReads = 0;
    const manifestProxy = new Proxy(source.submission.manifest, {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === "artifacts") {
          proxyReads += 1;
          return {
            configurable: true,
            enumerable: true,
            value: proxyReads <= 2 ? hashedArtifacts : tamperedArtifacts,
          };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
      get(target, prop, receiver) {
        if (prop === "artifacts") {
          proxyReads += 1;
          return proxyReads <= 2 ? hashedArtifacts : tamperedArtifacts;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const sourceProxy = {
      ...source,
      submission: { ...source.submission, manifest: manifestProxy },
    };
    const plannedProxy = planAutomaticReview({
      root,
      source: sourceProxy,
      selection: null,
      reviewAssignment: null,
      now: 100_000,
      hash,
      canonicalJson,
    }) as { state: string; command: { terms: { candidate: { upload_id: string; sha256: string; size_bytes: number } } } };

    expect(plannedProxy.state).toBe("action");
    expect(plannedProxy.command.terms.candidate.upload_id).toBe(hashedArtifacts[0].upload_id);
    expect(plannedProxy.command.terms.candidate.sha256).toBe("sha256:" + hashedArtifacts[0].descriptor.sha256);
    expect(plannedProxy.command.terms.candidate.size_bytes).toBe(hashedArtifacts[0].descriptor.size_bytes);
    expect(proxyReads).toBe(1);
  });
});
