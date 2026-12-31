import { z } from "zod";
import { hasVisibleLabel } from "../common";

export const TRUSTED_RESEARCH_LIMITS = Object.freeze({
  stored_bytes: 64 * 1024 * 1024, records: 4096, record_bytes: 8192,
  experiments: 16, job_slot_bytes: 2 * 1024 * 1024, metadata_bytes: 65536,
  cells: 48, decisions_per_cell: 64, samples: 32, ratio_bits: 2048,
  work: 20_000_000, chunk_work: 4096,
});
export const researchId = z.string().regex(/^[A-Za-z0-9_.:-]{1,160}$/);
export const researchHash = z.string().regex(/^sha256:[a-f0-9]{64}$/);

const visibleText = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      hasVisibleLabel,
      "Must contain visible text",
    );
/** Declared gaps or exclusions. Spellings that display alike are one entry.
 * The markets boundary keeps this file off the shared tag fold in src/api. */
const declaredKey = (value: string) => value.normalize("NFKC")
  .replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/g, " ").trim();
const declaredList = z.array(visibleText(256)).max(16).refine(
  v => new Set(v.map(declaredKey)).size === v.length, "Entries must be distinct");
export const researchClock = z.number().int().nonnegative().max(8_640_000_000_000_000);
export const researchPartition = z.enum(["train", "calibration", "final"]);
export type ResearchPartition = z.infer<typeof researchPartition>;
export const researchQualificationSchema = z.object({
  authorship: z.literal("synthetic_fixture"), authentication: z.literal("unqualified"),
  fixture_id: z.literal("paired-revision-v1"), external_untouchedness: z.literal("unqualified"),
}).strict();
export const RESEARCH_FIXTURE_QUALIFICATION = Object.freeze(researchQualificationSchema.parse({
  authorship: "synthetic_fixture", authentication: "unqualified",
  fixture_id: "paired-revision-v1", external_untouchedness: "unqualified",
}));
const scope = z.object({ owner_id: researchId, project_id: researchId, room_id: researchId }).strict();
export const researchIntervalSchema = z.object({ start_ms: researchClock, end_ms: researchClock }).strict()
  .refine(v => v.start_ms < v.end_ms);
export const researchRatioSchema = z.object({
  numerator: z.string().regex(/^(0|-?[1-9][0-9]{0,29})$/),
  denominator: z.string().regex(/^[1-9][0-9]{0,29}$/),
}).strict();
/** Prices and multipliers: nothing costs zero or less. */
const positiveResearchRatioSchema = researchRatioSchema.refine(
  v => /^[1-9]/.test(v.numerator), "Ratio must be positive");
export const researchClocksSchema = z.object({
  event_at_ms: researchClock, asserted_first_seen_at_ms: researchClock.nullable(),
  historical_first_available_at_ms: researchClock.nullable(),
  available_at_ms: researchClock.nullable(), received_at_ms: researchClock,
  recorded_at_ms: researchClock, locally_usable_at_ms: researchClock,
  effective_from_ms: researchClock, expires_at_ms: researchClock,
}).strict().refine(v => v.event_at_ms < v.expires_at_ms && v.effective_from_ms < v.expires_at_ms &&
  v.received_at_ms <= v.recorded_at_ms && v.recorded_at_ms <= v.locally_usable_at_ms &&
  (v.historical_first_available_at_ms === null || v.historical_first_available_at_ms >= v.event_at_ms) &&
  (v.available_at_ms === null || (v.historical_first_available_at_ms !== null &&
    v.available_at_ms >= v.historical_first_available_at_ms)) &&
  (v.asserted_first_seen_at_ms === null || v.asserted_first_seen_at_ms >= v.event_at_ms));
export const researchAssetSchema = z.object({
  asset_id: researchId, chain: researchId, genesis: researchId, mint: researchId,
  account_owner: researchId, token_program: researchId, decimals: z.number().int().min(0).max(18),
  classification: z.enum(["ordinary", "stock_backed"]), issuer_id: researchId.nullable(),
  instrument_id: researchId.nullable(), terms_version: researchId.nullable(),
}).strict().refine(v => {
  // Issuer evidence is checked field-by-field against the asset, so a
  // stock-backed asset with null issuer fields would match an equally
  // empty "applicable" issuer record; an ordinary asset must carry none.
  const identified = [v.issuer_id, v.instrument_id, v.terms_version]
    .every(field => field !== null);
  const unidentified = [v.issuer_id, v.instrument_id, v.terms_version]
    .every(field => field === null);
  return v.classification === "stock_backed" ? identified : unidentified;
}, "Issuer identity must match asset classification");
export const researchPayloadSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("identity"), asset: researchAssetSchema }).strict(),
  z.object({ kind: z.literal("controls"), asset_id: researchId, profile: researchId,
    mint_authority: researchId.nullable(), freeze_authority: researchId.nullable(),
    transfer_paused: z.boolean(),
    // An extension listed twice is one extension: the controls
    // profile is a set, as the stock control profile requires.
    extensions: z.array(researchId).max(16).refine(
      values => new Set(values).size === values.length,
      "Control extensions must be distinct"),
    supported: z.boolean() }).strict(),
  z.object({ kind: z.literal("issuer"), asset_id: researchId, applicability: z.enum(["applicable", "ordinary_inapplicable"]),
    issuer_id: researchId.nullable(), instrument_id: researchId.nullable(), terms_version: researchId.nullable(),
    active: z.boolean(), backing_transfers_to_pair: z.literal(false) }).strict(),
  z.object({ kind: z.literal("venue"), asset_id: researchId, venue_id: researchId }).strict(),
  z.object({ kind: z.literal("eligibility"), asset_id: researchId, principal_id: researchId,
    action: z.literal("secondary_trading"), decision: z.enum(["allowed", "denied", "unavailable"]) }).strict(),
  z.object({ kind: z.literal("session"), asset_id: researchId,
    market: z.enum(["issuer_primary", "secondary", "underlying"]),
    state: z.enum(["open", "closed", "halted", "unavailable", "ordinary_inapplicable"]) }).strict(),
  z.object({ kind: z.literal("multiplier"), asset_id: researchId, ratio: positiveResearchRatioSchema }).strict(),
  z.object({ kind: z.literal("mark"), asset_id: researchId, price: positiveResearchRatioSchema,
    currency: researchId, price_basis: z.literal("currency_per_scaled_unit") }).strict(),
  z.object({ kind: z.literal("flow"), asset_id: researchId, flow_bps: z.number().int().min(-10000).max(10000),
    liquidity_bps: z.number().int().min(0).max(10000) }).strict(),
  z.object({ kind: z.literal("semantic"), asset_id: researchId, direction: z.union([z.literal(-1), z.literal(0), z.literal(1)]),
    cluster_id: researchId, origin_id: researchId, independence_group: researchId, text: visibleText(2048) }).strict(),
  z.object({ kind: z.literal("execution"), decision_at_ms: researchClock, fill_at_ms: researchClock,
    price_basis: z.literal("currency_per_scaled_unit"), currency: researchId,
    base_price: positiveResearchRatioSchema, quote_price: positiveResearchRatioSchema,
    maximum_base_raw: z.string().regex(/^(0|[1-9][0-9]{0,29})$/), trading_fee_bps: z.number().int().min(0).max(10000),
    native_fee_raw: z.string().regex(/^(0|[1-9][0-9]{0,29})$/), native_asset_id: researchId,
    native_decimals: z.number().int().min(0).max(18), native_price_basis: z.literal("currency_per_raw_unit"),
    native_price: positiveResearchRatioSchema, spread_bps: z.number().int().min(0).max(10000),
    impact_bps: z.number().int().min(0).max(10000), execution_available: z.boolean(),
    costs: z.array(z.object({ kind: z.enum(["data", "model", "operating", "failed_attempt"]),
      asset_id: researchId, amount_raw: z.string().regex(/^(0|[1-9][0-9]{0,29})$/),
      price_per_raw_unit: positiveResearchRatioSchema, currency: researchId }).strict()).max(4),
  }).strict(),
  z.object({ kind: z.literal("gap"), interval: researchIntervalSchema, reason: researchId }).strict(),
]).refine(
  // A fill timestamped before the decision that caused it
  // is lookahead in serialized form.
  (v) => v.kind !== "execution" || v.fill_at_ms >= v.decision_at_ms,
  "Execution fill must not precede the decision");
export type ResearchPayload = z.infer<typeof researchPayloadSchema>;
/** New records name each cost exactly once and bind issuer identity to
 * applicability. Stored originals stay readable so the evaluator can
 * refuse incoherent evidence rather than lose retained history. */
export const researchIngestionPayloadSchema = researchPayloadSchema.refine(
  v => v.kind !== "execution" ||
    (v.costs.length === 4 && new Set(v.costs.map(c => c.kind)).size === 4),
  "Execution costs must name each kind once").refine(v => {
  if (v.kind !== "issuer") return true;
  const fields = [v.issuer_id, v.instrument_id, v.terms_version];
  return v.applicability === "applicable"
    ? fields.every(field => field !== null)
    : fields.every(field => field === null);
}, "Issuer identity must match applicability");
export const researchWireRecordSchema = z.object({
  id: researchId, lineage: researchId, revision: z.number().int().min(1).max(128), parent_id: researchId.nullable(),
  source_event_id: researchId, source_id: researchId, clocks: z.object({
    event_at_ms: researchClock, asserted_first_seen_at_ms: researchClock.nullable(),
    historical_first_available_at_ms: researchClock.nullable(), available_at_ms: researchClock.nullable(),
    effective_from_ms: researchClock, expires_at_ms: researchClock,
  }).strict(), payload: researchIngestionPayloadSchema,
}).strict().refine(v => {
  // The wire clocks are the researchClocksSchema fields without its
  // causal refine: a record available before it was first available, or
  // asserted seen before its event, is lookahead in serialized form.
  // A first revision has no parent; every later revision names one.
  const c = v.clocks;
  return c.event_at_ms < c.expires_at_ms && c.effective_from_ms < c.expires_at_ms &&
    (c.historical_first_available_at_ms === null ||
      c.historical_first_available_at_ms >= c.event_at_ms) &&
    (c.available_at_ms === null ||
      (c.historical_first_available_at_ms !== null &&
        c.available_at_ms >= c.historical_first_available_at_ms)) &&
    (c.asserted_first_seen_at_ms === null ||
      c.asserted_first_seen_at_ms >= c.event_at_ms) &&
    (v.revision === 1) === (v.parent_id === null) &&
    v.parent_id !== v.id;
});
export const researchCorpusPartSchema = z.object({
  version: z.literal("spawn.research-fixture-corpus.v1"), fixture_id: z.literal("paired-revision-v1"),
  corpus_id: z.literal("authored-paired-corpus-v1"), partition: researchPartition,
  records: z.array(researchWireRecordSchema).min(1).max(128),
}).strict().refine(part => {
  // One corpus part is one partition's revision chains: a repeated id or
  // lineage revision, or a parent naming no record in the part (or a
  // record of another lineage, or not the immediately prior revision),
  // breaks the chain the resolver later walks revision by revision.
  const byId = new Map(part.records.map(record => [record.id, record]));
  return byId.size === part.records.length &&
    new Set(part.records.map(record => `${record.lineage}:${record.revision}`))
      .size === part.records.length &&
    part.records.every(record =>
      // A null parent spells the first revision: a later revision with
      // no parent has no link back to revision 1, however unique its
      // lineage revision is.
      (record.revision === 1) === (record.parent_id === null) &&
      (record.parent_id === null ||
        (byId.has(record.parent_id) &&
          byId.get(record.parent_id)!.lineage === record.lineage &&
          byId.get(record.parent_id)!.revision === record.revision - 1)));
});
export type ResearchCorpusPart = z.infer<typeof researchCorpusPartSchema>;
export const researchSourceSchema = z.object({
  provider_id: z.literal("authored_observation_fixture"), account_ref: z.literal("fixture_account"),
  account_authentication: z.literal("unqualified_fixture"), destination_profile_id: z.literal("fixture_local_observation_v1"),
  operation_id: z.literal("read_authored_observation_v1"), producer_policy_hash: researchHash,
  request_hash: researchHash, receipt_id: researchId.nullable(), rights_hash: researchHash,
  rights_version: z.number().int().positive(),
  source_universe: z.array(researchId).max(16).refine(v => new Set(v).size === v.length),
  source_universe_hash: researchHash,
  gaps: declaredList, exclusions: declaredList,
}).strict()
  .refine(
    // A gap is material the source lacks, an exclusion material it left out.
    v => new Set([...v.gaps, ...v.exclusions].map(declaredKey)).size ===
      v.gaps.length + v.exclusions.length,
    "Declared gaps and exclusions must be disjoint")
  .refine(
    // The source universe entry and the receipt id name different
    // records; one value for both collapses their lookups.
    (value) => (value.receipt_id === null || !value.source_universe.includes(value.receipt_id)),
    "Source universe entry must differ from the receipt id",
  );
export const trustedResearchRecordSchema = z.object({
  version: z.literal("spawn.trusted-research-record.v1"), scope, dataset_id: researchId,
  partition: researchPartition, qualification: researchQualificationSchema,
  original: z.object({ store_id: researchId, original_id: researchId, original_hash: researchHash,
    raw_byte_hash: researchHash, raw_byte_count: z.number().int().min(1).max(65536), capture_fact_hash: researchHash }).strict(),
  source: researchSourceSchema, normalizer_version: z.literal("trusted_fixture_normalizer_v1"),
  dataset_version: z.literal("trusted_fixture_dataset_v1"), id: researchId, lineage: researchId,
  revision: z.number().int().min(1).max(128), previous_hash: researchHash.nullable(),
  source_event_id: researchId, source_id: researchId, clocks: researchClocksSchema,
  payload: researchPayloadSchema, payload_hash: researchHash, record_hash: researchHash,
}).strict().refine(v =>
  // The resolver walks each lineage revision by revision: revision 1
  // has no predecessor, and every later revision names the previous
  // record's hash. A first revision carrying a previous_hash, or a
  // later revision without one, breaks that chain in serialized form.
  (v.revision === 1) === (v.previous_hash === null),
  "A first revision has no previous hash; later revisions must name one");
export type TrustedResearchRecord = z.infer<typeof trustedResearchRecordSchema>;
export const researchDatasetSchema = z.object({
  version: z.literal("spawn.trusted-research-dataset.v1"), id: researchId, scope,
  qualification: researchQualificationSchema, allocation_id: researchHash, producer_policy_hash: researchHash,
  corpus_id: z.literal("authored-paired-corpus-v1"), grant_hash: researchHash,
  state: z.enum(["collecting", "sealed", "incomplete", "stale"]), reason: researchId.nullable(),
  seal_at_ms: researchClock.nullable(), manifest_hash: researchHash.nullable(),
  partitions: z.array(z.object({ partition: researchPartition, plan_id: researchId,
    original_id: researchId, raw_hash: researchHash, record_hashes: z.array(researchHash).max(128) }).strict()).length(3),
  assets: z.tuple([researchAssetSchema, researchAssetSchema]),
  intervals: z.tuple([researchIntervalSchema, researchIntervalSchema, researchIntervalSchema]),
  source_event_ids: z.array(researchId).max(384),
  untouched_scope: z.literal("native_sql_owner_only"), live_execution_available: z.literal(false),
}).strict().refine(v =>
  // Intervals are positional (train, calibration, final) and the resolver
  // indexes them by partition name, while the kernel already requires this
  // exact order. A repeated partition would leave another absent yet still
  // resolve its records; the asset tuple is a pair, never one asset twice.
  v.partitions.length === 3 &&
  v.partitions[0].partition === "train" &&
  v.partitions[1].partition === "calibration" &&
  v.partitions[2].partition === "final" &&
  v.assets[0].asset_id !== v.assets[1].asset_id &&
  // The asset pair is one market's two legs: legs on different
  // chains name no pair a quote can settle on, as the causal
  // dataset and autonomous market schemas already require.
  v.assets[0].chain === v.assets[1].chain &&
  // Same chain, different genesis is a different cluster
  // incarnation: the pair would settle across clusters.
  v.assets[0].genesis === v.assets[1].genesis &&
  // Distinct asset ids over one mint are one asset twice:
  // the pair would quote the mint against itself.
  v.assets[0].mint !== v.assets[1].mint &&
  // A sealed dataset is the one the resolver and kernel will read: it
  // must carry the seal time and manifest hash sealing produced, its
  // positional intervals must not overlap the next partition's, and a
  // source event listed twice is one event.
  (v.state !== "sealed" ||
    (v.seal_at_ms !== null && v.manifest_hash !== null)) &&
  v.intervals[1].start_ms >= v.intervals[0].end_ms &&
  v.intervals[2].start_ms >= v.intervals[1].end_ms &&
  new Set(v.source_event_ids).size === v.source_event_ids.length &&
  // The evaluation kernel consumes each listed record once.
  v.partitions.every(p => new Set(p.record_hashes).size === p.record_hashes.length),
  "Dataset partitions must be train, calibration, final with distinct assets");
export type ResearchDataset = z.infer<typeof researchDatasetSchema>;
export type ResearchDatasetSelector = Pick<ResearchDataset, "id" | "state" | "manifest_hash" | "qualification" | "reason">;

// Unit4 owns these rows. Unit3 validates them before any partition read.
export const researchAccessSchema = z.object({
  job_id: researchId, dataset_id: researchId, dataset_hash: researchHash,
  registration_hash: researchHash, allocation_id: researchHash,
  phase: z.enum(["registered", "training", "fit_frozen", "calibration", "final_claimed", "complete", "failed", "stale"]),
  fit_hash: researchHash.nullable(), final_claim_hash: researchHash.nullable(),
}).strict().refine(access => {
  // The phase is a progression: a fit hash exists exactly once the fit is
  // frozen, and a final claim only after that. A registered/training row
  // carrying a final claim, or a final_claimed/complete row with no claim
  // (or no fit), asserts a stage the job never reached. Failed/stale rows
  // may stop at any point, but a claim still implies a frozen fit.
  const fitted = ["fit_frozen", "calibration", "final_claimed", "complete"]
    .includes(access.phase);
  const claimed = ["final_claimed", "complete"].includes(access.phase);
  if (access.phase === "failed" || access.phase === "stale")
    return access.final_claim_hash === null || access.fit_hash !== null;
  return (access.fit_hash !== null) === fitted &&
    (access.final_claim_hash !== null) === claimed;
});
export type ResearchAccess = z.infer<typeof researchAccessSchema>;
export const researchFinalClaimSchema = z.object({
  job_id: researchId, dataset_id: researchId, dataset_hash: researchHash,
  registration_hash: researchHash, allocation_id: researchHash, claimed_at_ms: researchClock,
}).strict();
export type ResearchFinalClaim = z.infer<typeof researchFinalClaimSchema>;
