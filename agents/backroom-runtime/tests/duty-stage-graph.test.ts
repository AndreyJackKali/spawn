import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import type {
  BackroomManifest,
  DutyArchetypeProvider,
  DutyExecutionRequest,
} from '../src/duty-contracts.ts';
import { executeBackroomDuty, resolveEffectiveStages, type DutyStageJournal } from '../src/duty-runner.ts';

// Recompute the manifest digest the way verifyManifestDigest does, so each
// mutated manifest below is a correctly digested manifest (as an exporter
// would publish it), not merely a tampered one.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function redigest(manifest: BackroomManifest): BackroomManifest {
  const unsigned: Record<string, unknown> = { ...manifest };
  delete unsigned.manifest_sha256;
  manifest.manifest_sha256 = createHash('sha256')
    .update(canonicalJson(unsigned))
    .digest('hex');
  return manifest;
}

function fixture(mutate: (manifest: BackroomManifest) => void) {
  const manifest = structuredClone(getBackroomManifest('AL1C3-00'));
  manifest.native_stages = structuredClone(resolveEffectiveStages(manifest));
  manifest.services[0].verification_predicate.required_stage_ids = manifest.native_stages.map((stage) => stage.id);
  // This is a synthetic staged blueprint fixture, not the published
  // source-other AL1C3 manifest. Preserve the graph-test boundary when
  // the source/stages/definition coherence check runs at admission.
  manifest.source_kind = 'blueprint';
  mutate(manifest);
  manifest.definition_sha256 = createHash('sha256')
    .update(canonicalJson(manifest.native_stages)).digest('hex');
  redigest(manifest);
  const request: DutyExecutionRequest = {
    trigger: 'authorized_request', room_id: 'AL1C3-00',
    runtime_room_id: 'room_fixture_duty', request_id: 'request_fixture',
    brief: 'Review the selected synthetic material.',
    materials_and_permissions: 'Synthetic fixture, private review only.',
    expected_lease_generation: 7,
  };
  let issued = 0, fenceChecks = 0;
  const provider: DutyArchetypeProvider = {
    async executeStage(input) {
      issued++;
      return {
        summary: 'Synthetic original reviewed.', evidence_kind: input.stage.evidence,
        output: { fixture: true }, checks_passed: true,
      };
    },
  };
  const journal: DutyStageJournal = {
    acquire(stage) {
      return {
        kind: 'issue',
        attempt: {
          attempt_id: 'attempt_' + stage.id, request_id: request.request_id,
          idempotency_key: 'original_' + stage.id,
          runtime_room_id: request.runtime_room_id!, lease_generation: 7,
        },
      };
    },
    commit() {},
  };
  const lifecycleFence = {
    assertRunning() { fenceChecks++; return 7; },
  };
  return {
    manifest,
    run: () => executeBackroomDuty(manifest, request, { provider, journal, lifecycleFence }),
    counts: () => ({ issued, fenceChecks }),
  };
}

test('a stage naming a missing input stage is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    manifest.native_stages[0].inputStepIds = ['missing-stage'];
  });
  await assert.rejects(() => f.run(), /DUTY_STAGE_GRAPH_INVALID/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a stage naming a later stage as its input is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    const later = structuredClone(manifest.native_stages[0]);
    later.id = 'later-stage';
    manifest.native_stages[0].inputStepIds = ['later-stage'];
    manifest.native_stages.push(later);
  });
  await assert.rejects(() => f.run(), /DUTY_STAGE_GRAPH_INVALID/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a duplicated stage id is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    manifest.native_stages.push(structuredClone(manifest.native_stages[0]));
  });
  await assert.rejects(() => f.run(), /Native stage ids must be unique/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a verification predicate requiring no stage is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    manifest.services[0].verification_predicate.required_stage_ids = [];
  });
  await assert.rejects(() => f.run(), /DUTY_STAGE_GRAPH_INVALID/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a verification predicate requiring a missing stage is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    manifest.services[0].verification_predicate.required_stage_ids = ['missing-stage'];
  });
  await assert.rejects(() => f.run(), /DUTY_STAGE_GRAPH_INVALID/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a verification predicate requiring one stage twice is refused before any provider effect', async () => {
  const f = fixture((manifest) => {
    const required = manifest.services[0].verification_predicate.required_stage_ids;
    manifest.services[0].verification_predicate.required_stage_ids = [required[0], required[0]];
  });
  await assert.rejects(() => f.run(), /DUTY_STAGE_GRAPH_INVALID/);
  assert.deepEqual(f.counts(), { issued: 0, fenceChecks: 0 });
});

test('a stage naming an earlier stage as its input still completes with that input visible', async () => {
  const f = fixture((manifest) => {
    const second = structuredClone(manifest.native_stages[0]);
    second.id = 'second-stage';
    second.inputStepIds = [manifest.native_stages[0].id];
    manifest.native_stages.push(second);
  });
  const result = await f.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.verification_passed, true);
  assert.deepEqual(result.stage_receipts[1].input_stage_ids, [f.manifest.native_stages[0].id]);
  assert.equal(f.counts().issued, 2);
});
