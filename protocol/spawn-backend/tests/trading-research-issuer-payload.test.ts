import { describe, expect, it } from "vitest";
import {
  RESEARCH_FIXTURE_QUALIFICATION, researchIngestionPayloadSchema,
  researchPayloadSchema, researchWireRecordSchema, trustedResearchRecordSchema,
} from "../src/trading/trusted-research-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const clocks = {
  event_at_ms: 1000, asserted_first_seen_at_ms: 1100,
  historical_first_available_at_ms: 1200, available_at_ms: 1300,
  effective_from_ms: 1000, expires_at_ms: 9000,
};
const wire = (payload: unknown) => ({
  id: "record-1", lineage: "lineage-1", revision: 1, parent_id: null,
  source_event_id: "event-1", source_id: "source-1", clocks, payload,
});
const retained = (payload: unknown) => ({
  version: "spawn.trusted-research-record.v1", scope: { owner_id: "owner", project_id: "project", room_id: "room" },
  dataset_id: "dataset-1", partition: "final", qualification: RESEARCH_FIXTURE_QUALIFICATION,
  original: { store_id: "store-1", original_id: "original-1", original_hash: HASH,
    raw_byte_hash: HASH, raw_byte_count: 128, capture_fact_hash: HASH },
  source: { provider_id: "authored_observation_fixture", account_ref: "fixture_account",
    account_authentication: "unqualified_fixture", destination_profile_id: "fixture_local_observation_v1",
    operation_id: "read_authored_observation_v1", producer_policy_hash: HASH, request_hash: HASH,
    receipt_id: null, rights_hash: HASH, rights_version: 1, source_universe: ["asset-1"],
    source_universe_hash: HASH, gaps: [], exclusions: [] },
  normalizer_version: "trusted_fixture_normalizer_v1", dataset_version: "trusted_fixture_dataset_v1",
  id: "record-1", lineage: "lineage-1", revision: 1, previous_hash: null,
  source_event_id: "event-1", source_id: "source-1",
  clocks: { ...clocks, received_at_ms: 1400, recorded_at_ms: 1500, locally_usable_at_ms: 1600 },
  payload, payload_hash: HASH, record_hash: HASH,
});
const cases = (["applicable", "ordinary_inapplicable"] as const).flatMap(applicability =>
  Array.from({ length: 8 }, (_, mask) => ({
    payload: { kind: "issuer" as const, asset_id: "asset-1", applicability,
      issuer_id: mask & 1 ? "issuer-1" : null,
      instrument_id: mask & 2 ? "instrument-1" : null,
      terms_version: mask & 4 ? "terms-v1" : null,
      active: true, backing_transfers_to_pair: false as const },
    coherent: applicability === "applicable" ? mask === 7 : mask === 0,
  })),
);

describe("fresh issuer research applicability", () => {
  it("binds new issuer payloads and wire records for every identity combination", () => {
    for (const { payload, coherent } of cases) {
      expect(researchIngestionPayloadSchema.safeParse(payload).success).toBe(coherent);
      expect(researchWireRecordSchema.safeParse(wire(payload)).success).toBe(coherent);
    }
  });

  it("preserves retained incoherent issuer records for existing resolver refusal", () => {
    for (const { payload } of cases) {
      expect(researchPayloadSchema.safeParse(payload).success).toBe(true);
      const original = retained(payload);
      const parsed = trustedResearchRecordSchema.safeParse(original);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.payload).toEqual(payload);
        expect(parsed.data.payload_hash).toBe(original.payload_hash);
        expect(parsed.data.record_hash).toBe(original.record_hash);
      }
    }
  });

  it("keeps non-issuer ingestion unchanged", () => {
    const payload = { kind: "venue", asset_id: "asset-1", venue_id: "venue-1" };
    expect(researchIngestionPayloadSchema.safeParse(payload).success).toBe(true);
    expect(researchWireRecordSchema.safeParse(wire(payload)).success).toBe(true);
  });
});
