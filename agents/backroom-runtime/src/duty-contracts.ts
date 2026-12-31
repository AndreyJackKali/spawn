import * as v from 'valibot';

export const DUTY_RECEIPT_VERSION = 'spawn.backroom-duty-receipt.v1' as const;
export const DUTY_MANIFEST_VERSION = 'spawn.public-backroom-manifest.v1' as const;
export const DUTY_CATALOGUE_VERSION = 'spawn.public-backroom-manifests.v1' as const;

// /\S/ alone accepts text made only of blank-rendering characters
// (zero-width space/joiner, variation selectors, Hangul fillers, the
// Braille blank): none of them is JavaScript \s, yet they render as
// nothing, so invisible human evidence would pass as a checked receipt.
// Mirror the blank-rendering set in protocol/src/api/visibleText.ts;
// this inspects a copy and never rewrites the stored text.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Co}\p{Noncharacter_Code_Point}\u2800\uFFFC]/gu;
export function hasVisibleDutyText(value: string): boolean {
  // A lone surrogate is not renderable text either: it survives the
  // blank-rendering strip (Cs is in none of those classes) yet displays
  // as nothing meaningful and is not well-formed Unicode. Refuse it
  // with the same isWellFormed guard the sibling visible-text checks
  // use (contracts.ts binding message, monid-contracts shortText).
  return value.isWellFormed() && value.replace(BLANK_RENDERING, '').length > 0;
}

const nonEmptyText = v.pipe(v.string(), v.minLength(1), v.check(hasVisibleDutyText));
const sha256Hex = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const identifier = v.pipe(v.string(), v.regex(/^[a-z0-9][a-z0-9._-]*$/));

export const archetypeSchema = v.picklist([
  'research',
  'art',
  'coding',
  'video',
  'live_avatar',
]);
export type BackroomArchetype = v.InferOutput<typeof archetypeSchema>;

export const evidenceKindSchema = v.picklist(['text', 'image', 'video', 'record']);
export type DutyEvidenceKind = v.InferOutput<typeof evidenceKindSchema>;

export const capabilitySchema = v.picklist([
  'room.context',
  'room.artifacts',
  'text.generate',
  'coding.diff_review',
  'coding.repository_write',
  'research.cited_findings',
  'research.web_search',
  'art.image_generate',
  'video.render',
  'avatar.live_session',
  'media.upload',
]);
export type DeclaredCapability = v.InferOutput<typeof capabilitySchema>;

export const dutyStageSchema = v.strictObject({
  id: identifier,
  contributor: v.picklist(['agent', 'human']),
  evidence: evidenceKindSchema,
  manualEvidence: v.optional(v.picklist(['record', 'image', 'video'])),
  roleId: identifier,
  action: nonEmptyText,
  inputStepIds: v.optional(v.array(identifier)),
  roleName: nonEmptyText,
});
export type DutyStage = v.InferOutput<typeof dutyStageSchema>;

const promptFieldSchema = v.strictObject({
  type: v.literal('string'),
  minLength: v.literal(1),
  description: nonEmptyText,
});

export const backroomServiceOfferSchema = v.strictObject({
  service_id: identifier,
  title: nonEmptyText,
  required_inputs_schema: v.strictObject({
    type: v.literal('object'),
    properties: v.strictObject({
      brief: promptFieldSchema,
      materials_and_permissions: promptFieldSchema,
    }),
    required: v.tuple([v.literal('brief'), v.literal('materials_and_permissions')]),
    additionalProperties: v.literal(false),
  }),
  permitted_outputs_and_rights: v.strictObject({
    outputs: v.pipe(v.array(nonEmptyText), v.minLength(1),
      v.check(values => new Set(values).size === values.length)),
    rights_scope: v.literal('private_review_only'),
  }),
  expected_turnaround_sec: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
  base_price_micro_usd: v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]*)$/)),
  currency: v.literal('USDC'),
  verification_predicate: v.strictObject({
    type: v.literal('review_against_evidence'),
    acceptance: nonEmptyText,
    required_stage_ids: v.array(identifier),
  }),
});
export type BackroomServiceOffer = v.InferOutput<typeof backroomServiceOfferSchema>;

export const backroomSkillSchema = v.strictObject({
  skill_id: identifier,
  version: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
  service_id: identifier,
  dependency_digests: v.pipe(
    v.array(sha256Hex),
    v.minLength(2),
    v.check(
      (digests) => new Set(digests).size === digests.length,
      'DUPLICATE_SKILL_DEPENDENCY_DIGEST',
    ),
  ),
});
export type BackroomSkill = v.InferOutput<typeof backroomSkillSchema>;

export const backroomManifestSchema = v.pipe(v.strictObject({
  schema_version: v.literal(DUTY_MANIFEST_VERSION),
  room_id: v.pipe(v.string(), v.regex(/^(The Backrooms|[A-Z0-9]+-[0-9]{2})$/)),
  site: v.pipe(v.string(), v.regex(/^F01-(0[1-9]|1[01])-(0[1-9]|1[0-4])$/)),
  campus_id: v.pipe(v.string(), v.regex(/^C(0[1-9]|1[01])$/)),
  source_kind: v.picklist(['nativeTarget', 'blueprint', 'other']),
  // Public manifests carry no installed host room identity.
  native_target_room_id: v.null(),
  definition_sha256: v.nullable(sha256Hex),
  registry_room_sha256: sha256Hex,
  archetype: archetypeSchema,
  video_tool: v.optional(v.picklist(['clips', 'memes'])),
  visibility_default: v.literal('private'),
  automatic_runs: v.literal(false),
  custodian: v.strictObject({
    name: nonEmptyText,
    persona: nonEmptyText,
    duties: v.pipe(v.array(nonEmptyText), v.minLength(1),
      v.check(values => new Set(values).size === values.length)),
  }),
  // A service_id is how a request names its offer (executeBackroomDuty
  // selects with find), so two offers under one id would silently run
  // the first offer's price and verification predicate while the second
  // is unreachable. Refuse the ambiguity at the schema every manifest
  // reader shares, as loadBackroomCatalogue refuses duplicate room ids.
  services: v.pipe(v.array(backroomServiceOfferSchema), v.minLength(1),
    v.check(services => new Set(services.map(service => service.service_id)).size === services.length,
      'DUPLICATE_BACKROOM_SERVICE_ID')),
  skills: v.pipe(v.array(backroomSkillSchema), v.minLength(1)),
  // Stage ids key receipts, journal work and required-stage checks, so a
  // repeated id would let one stage's receipt stand in for another's.
  native_stages: v.pipe(
    v.array(dutyStageSchema),
    v.check(
      (stages) => new Set(stages.map((stage) => stage.id)).size === stages.length,
      'Native stage ids must be unique',
    ),
  ),
  declared_capabilities: v.pipe(v.array(capabilitySchema), v.minLength(1),
    v.check(values => new Set(values).size === values.length)),
  manifest_sha256: sha256Hex,
  source_manifest_sha256: sha256Hex,
}), v.check(
  (manifest) =>
    new Set(manifest.skills.map((skill) => skill.skill_id)).size ===
      manifest.skills.length &&
    manifest.skills.every((skill) =>
      manifest.services.some((service) => service.service_id === skill.service_id),
    ),
  'MANIFEST_SKILL_REFERENCE_INVALID',
), v.check(
  (manifest) =>
    manifest.campus_id === 'C' + manifest.site.slice(4, 6) &&
    (!manifest.video_tool || manifest.archetype === 'video'),
  'Manifest campus must match its site and video_tool requires a video archetype',
), v.check(
  // A blueprint executes its defined stages; only non-blueprint sources
  // may use the runner's synthetic custodian-duty fallback.
  (manifest) => (manifest.source_kind === 'blueprint') === (manifest.native_stages.length > 0),
  'Blueprint source must have native stages and non-blueprint sources must not',
), v.check(
  (manifest) => manifest.source_kind !== 'blueprint' || manifest.definition_sha256 !== null,
  'Blueprint source requires its definition digest',
));
export type BackroomManifest = v.InferOutput<typeof backroomManifestSchema>;

export const backroomCatalogueSchema = v.strictObject({
  schema_version: v.literal(DUTY_CATALOGUE_VERSION),
  registry_sha256: sha256Hex,
  source_catalogue_sha256: sha256Hex,
  automatic_runs: v.literal(false),
  offers_enabled: v.literal(false),
  manifests: v.pipe(v.array(backroomManifestSchema), v.length(111)),
});
export type BackroomCatalogue = v.InferOutput<typeof backroomCatalogueSchema>;

export type DutyTrigger = 'authorized_request' | 'commission' | 'owner_resume' | 'idle_tick';

function isRealCalendarTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isReadableTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export const dutyHumanSubmissionSchema = v.strictObject({
  stage_id: identifier,
  submitted_by: nonEmptyText,
  evidence_kind: evidenceKindSchema,
  content: nonEmptyText,
  artifact_ref: nonEmptyText,
  submitted_at: v.pipe(
    v.string(),
    v.isoTimestamp(),
    v.check(isRealCalendarTimestamp, 'INVALID_DUTY_TIMESTAMP'),
    v.check(isReadableTimestamp, 'INVALID_DUTY_TIMESTAMP'),
  ),
});
export type DutyHumanSubmission = v.InferOutput<typeof dutyHumanSubmissionSchema>;

export interface DutyExecutionRequest {
  trigger: DutyTrigger;
  room_id: string;
  runtime_room_id?: string;
  service_id?: string;
  request_id: string;
  brief: string;
  materials_and_permissions: string;
  expected_lease_generation?: number;
  human_submissions?: Record<string, DutyHumanSubmission>;
}

export interface DutyStageReceipt {
  stage_id: string;
  contributor: 'agent' | 'human';
  role_id: string;
  role_name: string;
  evidence_kind: DutyEvidenceKind;
  input_stage_ids: string[];
  summary: string;
  output: Record<string, unknown>;
  artifact_sha256: string;
  checks_passed: boolean;
  submitted_by?: string;
}

export interface PendingHumanStage {
  stage_id: string;
  role_id: string;
  role_name: string;
  action: string;
  evidence_kind: DutyEvidenceKind;
  input_stage_ids: string[];
}

export interface BackroomDutyReceipt {
  schema_version: typeof DUTY_RECEIPT_VERSION;
  request_id: string;
  room_id: string;
  runtime_room_id: string;
  site: string;
  campus_id: string;
  archetype: BackroomArchetype;
  service_id: string;
  manifest_sha256: string;
  lease_generation: number;
  status: 'completed' | 'awaiting_human' | 'failed';
  custodian_name: string;
  stage_receipts: DutyStageReceipt[];
  pending_human_stage: PendingHumanStage | null;
  verification_passed: boolean;
  acceptance: string;
  artifact_digest_sha256: string;
  receipt_sha256: string;
}

export interface DutyStageAttempt {
  attempt_id: string;
  request_id: string;
  idempotency_key: string;
  runtime_room_id: string;
  lease_generation: number;
}

export interface DutyStageExecutionInput {
  attempt?: DutyStageAttempt;
  manifest: BackroomManifest;
  service: BackroomServiceOffer;
  stage: DutyStage;
  brief: string;
  materials_and_permissions: string;
  visible_prior_receipts: DutyStageReceipt[];
  declared_capabilities: readonly DeclaredCapability[];
}

export interface DutyStageExecutionResult {
  summary: string;
  output: Record<string, unknown>;
  evidence_kind: DutyEvidenceKind;
  checks_passed: boolean;
  notes?: string[];
}

export interface DutyLifecycleFence {
  assertRunning(roomId: string, expectedLeaseGeneration?: number): number | Promise<number>;
}

export interface DutyArchetypeProvider {
  executeStage(input: DutyStageExecutionInput): Promise<DutyStageExecutionResult>;
  /** Observe only the original attempt. Never submit another task here. */
  reconcileStage?(input: DutyStageExecutionInput): Promise<DutyStageExecutionResult | null>;
}

export class DutyRuntimeError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number = 409, message?: string) {
    super(message ?? code);
    this.name = 'DutyRuntimeError';
    this.code = code;
    this.status = status;
  }
}
