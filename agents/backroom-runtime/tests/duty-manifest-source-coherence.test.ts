import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import * as v from 'valibot';
import { loadBackroomCatalogue } from '../src/duty-catalogue.ts';
import {
  backroomCatalogueSchema,
  backroomManifestSchema,
  type BackroomManifest,
  type DutyExecutionRequest,
} from '../src/duty-contracts.ts';
import { executeBackroomDuty } from '../src/duty-runner.ts';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + canonicalJson(item)).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}
function redigest(manifest: BackroomManifest): BackroomManifest {
  const unsigned: Record<string, unknown> = { ...manifest };
  delete unsigned.manifest_sha256;
  return { ...manifest, manifest_sha256: createHash('sha256').update(canonicalJson(unsigned)).digest('hex') };
}

const catalogue = loadBackroomCatalogue();
const blueprint = catalogue.manifests.find(manifest => manifest.source_kind === 'blueprint')!;
const nativeTarget = catalogue.manifests.find(manifest => manifest.source_kind === 'nativeTarget')!;
const other = catalogue.manifests.find(manifest => manifest.source_kind === 'other')!;

function sourceMismatchCases() {
  const noStages = structuredClone(blueprint);
  noStages.native_stages = [];
  for (const service of noStages.services) service.verification_predicate.required_stage_ids = [];
  const noDefinition = structuredClone(blueprint);
  noDefinition.definition_sha256 = null;
  const nonBlueprint = [nativeTarget, other].map(original => {
    const copy = structuredClone(original);
    copy.native_stages = structuredClone(blueprint.native_stages);
    for (const service of copy.services)
      service.verification_predicate.required_stage_ids = copy.native_stages.map(stage => stage.id);
    return copy;
  });
  return [
    { description: 'blueprint without stages', manifest: redigest(noStages) },
    { description: 'blueprint without a definition digest', manifest: redigest(noDefinition) },
    { description: 'native target with stages', manifest: redigest(nonBlueprint[0]!) },
    { description: 'other source with stages', manifest: redigest(nonBlueprint[1]!) },
  ];
}

test('all 111 published manifests and legitimate native-target definition digests remain valid', () => {
  assert.equal(catalogue.manifests.length, 111);
  assert.equal(v.safeParse(backroomCatalogueSchema, catalogue).success, true);
  for (const manifest of catalogue.manifests) {
    assert.equal(v.safeParse(backroomManifestSchema, manifest).success, true);
  }
  assert.equal(v.safeParse(backroomManifestSchema, nativeTarget).success, true);
  assert.equal(v.safeParse(backroomManifestSchema, other).success, true);
});

for (const { description, manifest } of sourceMismatchCases()) {
  test('refuses re-digested ' + description + ' at schema and catalogue admission', () => {
    assert.equal(v.safeParse(backroomManifestSchema, manifest).success, false);
    const changedCatalogue = {
      ...catalogue,
      manifests: catalogue.manifests.map(candidate => candidate.room_id === manifest.room_id ? manifest : candidate),
    };
    assert.equal(v.safeParse(backroomCatalogueSchema, changedCatalogue).success, false);
  });

  test('refuses ' + description + ' before the runtime fence, journal or provider', async () => {
    const request: DutyExecutionRequest = {
      trigger: 'authorized_request', room_id: manifest.room_id,
      runtime_room_id: 'fixture_room', request_id: 'fixture_request',
      brief: 'Synthetic coherence check.', materials_and_permissions: 'No external work.',
      expected_lease_generation: 1,
    };
    let fenceCalls = 0, journalCalls = 0, providerCalls = 0;
    await assert.rejects(
      () => executeBackroomDuty(manifest, request, {
        lifecycleFence: { assertRunning() { fenceCalls++; throw new Error('fixture fence reached'); } },
        journal: { acquire() { journalCalls++; throw new Error('fixture journal reached'); }, commit() {} },
        provider: { async executeStage() { providerCalls++; throw new Error('fixture provider reached'); } },
      }),
      error => error instanceof v.ValiError,
    );
    assert.deepEqual({ fenceCalls, journalCalls, providerCalls }, { fenceCalls: 0, journalCalls: 0, providerCalls: 0 });
  });
}
