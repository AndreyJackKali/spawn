import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import {
  retainedTermsSchema,
  termsSchema,
} from "../src/commissioning/contracts";
import {
  validateCandidateManifest,
  validateCommissionQuote,
} from "../src/commissioning/protocol";

const HASH = `sha256:${"a".repeat(64)}`;

const baseTerms = {
  schema_version: "work_order.v1" as const,
  order_id: "order_1",
  root_objective_id: "obj_1",
  parent_order_id: null,
  requester_room_id: "room_req",
  submitting_role_id: "role_1",
  recipient_service_id: "svc_1",
  service_card_hash: HASH,
  capability: "research_v1",
  brief: "Analyze dataset A.",
  inputs: [],
  deliverables: [{ name: "report", schema: "md_v1", required: true }],
  acceptance_tests: ["includes methodology"],
  allowed_tools: ["read_input"],
  model_route_ids: ["route_1"],
  allowed_child_service_ids: [],
  dependency_plan_hash: HASH,
  execution_policy_hash: HASH,
  limits: {
    max_micro_usd: "400000",
    max_turns: 10,
    max_tool_calls: 20,
    max_depth: 2,
    max_revisions: 2,
    max_output_bytes: 65536,
    max_input_tokens: 10000,
    max_output_tokens: 4000,
    max_media_duration_ms: 0,
    max_storage_bytes: 65536,
    max_concurrent_effects: 1,
  },
  payer: "recipient" as const,
  reservation_scope: "order_lifetime" as const,
  settlement_rule: "verified_usage" as const,
  payer_policy_hash: HASH,
  export_policy_hash: HASH,
  retention_policy_hash: HASH,
  cancellation_terms_hash: HASH,
  permitted_subprocessor_ids: [],
  partial_delivery_allowed: false,
  independent_review_required: false,
  deadline_at: 1_800_000_000_000,
};

function expectDomainError(fn: () => unknown, code: string, status: number): void {
  try {
    fn();
    expect.unreachable(`Expected DomainError(${code}, ${status})`);
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    expect((error as DomainError).status).toBe(status);
  }
}

describe("commissioning contracts trimmed acceptance_tests and protocol error-code preservation", () => {
  it("rejects whitespace-padded duplicate acceptance_tests in termsSchema with acceptance_tests path", () => {
    expect(termsSchema.safeParse(baseTerms).success).toBe(true);
    const dupTrimmed = termsSchema.safeParse({
      ...baseTerms,
      acceptance_tests: ["includes methodology", " includes methodology "],
    });
    expect(dupTrimmed.success).toBe(false);
    if (!dupTrimmed.success) {
      expect(dupTrimmed.error.issues[0]?.path).toEqual(["acceptance_tests"]);
    }
  });

  it("rejects an acceptance test repeated with blank-rendering edge padding", () => {
    const dupPadded = termsSchema.safeParse({
      ...baseTerms,
      acceptance_tests: [
        "includes methodology",
        "\u200dincludes methodology\u2800",
      ],
    });
    expect(dupPadded.success).toBe(false);
    if (!dupPadded.success) {
      expect(dupPadded.error.issues[0]?.path).toEqual(["acceptance_tests"]);
    }
    for (const padded of ["includes\u200c methodology"]) {
      const dupBesideSpace = termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["includes methodology", padded],
      });
      expect(dupBesideSpace.success).toBe(false);
      if (!dupBesideSpace.success) {
        expect(dupBesideSpace.error.issues[0]?.path).toEqual([
          "acceptance_tests",
        ]);
      }
    }
    expect(
      termsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["includes\u200cmethodology", "includes methodology"],
      }).success,
    ).toBe(true);
    // Retained (prior-writer) terms keep the trim-only duplicate key:
    // grandfathered acceptance_tests differing only by blank-rendering
    // fillers still decode for lifecycle re-reads.
    expect(
      retainedTermsSchema.safeParse({
        ...baseTerms,
        acceptance_tests: ["\u2800", "\u115f"],
      }).success,
    ).toBe(true);
  });

  it("preserves UNFUNDED_QUOTE (409) from validateCommissionQuote when cost exceeds charge", () => {
    const terms = termsSchema.parse(baseTerms);
    const now = 1_000;
    expectDomainError(
      () =>
        validateCommissionQuote(
          {
            schema_version: "commission_quote.v1",
            quote_id: "quote_1",
            version: 1,
            order_id: terms.order_id,
            terms_hash: hash(terms),
            price_revision: "price_1",
            charge_max_micro_usd: "200000",
            cost_max_micro_usd: "250000",
            issued_at: now - 1,
            expires_at: now + 60_000,
          },
          terms,
          now,
        ),
      "UNFUNDED_QUOTE",
      409,
    );
  });

  it("preserves MANIFEST_DUPLICATE (422) and CHECK_DUPLICATE (422) from validateCandidateManifest", () => {
    const terms = termsSchema.parse({
      ...baseTerms,
      deliverables: [
        { name: "report", schema: "md_v1", required: true },
        { name: "summary", schema: "md_v1", required: false },
      ],
      acceptance_tests: ["includes methodology", "cites sources"],
    });
    const baseItem = {
      deliverable_name: "report",
      schema: "md_v1",
      artifact_id: "art_1",
      artifact_revision: 1,
      content_hash: HASH,
      byte_length: 128,
      mime_type: "text/markdown",
      license_hash: HASH,
      provenance_hash: HASH,
    };
    const baseManifest = {
      schema_version: "commission_manifest.v1",
      order_id: terms.order_id,
      terms_hash: hash(terms),
      attempt_id: "att_1",
      executor_agent_id: "agent_1",
      executor_agent_version: 1,
      // Non-partial delivery must contain every agreed deliverable, even
      // an optional one. Keep this fixture complete so each guard below
      // changes only the duplicate dimension it is testing.
      items: [baseItem, { ...baseItem, deliverable_name: "summary", artifact_id: "art_2" }],
      checks: [
        { acceptance_test: "includes methodology", passed: true, evidence_hash: HASH },
        { acceptance_test: "cites sources", passed: true, evidence_hash: HASH },
      ],
    };

    expect(validateCandidateManifest(baseManifest, terms)).toEqual(baseManifest);

    expectDomainError(
      () =>
        validateCandidateManifest(
          {
            ...baseManifest,
            items: [baseItem, { ...baseItem, artifact_id: "art_2" }],
          },
          terms,
        ),
      "MANIFEST_DUPLICATE",
      422,
    );

    expectDomainError(
      () =>
        validateCandidateManifest(
          {
            ...baseManifest,
            items: [baseItem, { ...baseItem, deliverable_name: "summary" }],
          },
          terms,
        ),
      "MANIFEST_DUPLICATE",
      422,
    );

    expectDomainError(
      () =>
        validateCandidateManifest(
          {
            ...baseManifest,
            checks: [baseManifest.checks[0], baseManifest.checks[0]],
          },
          terms,
        ),
      "CHECK_DUPLICATE",
      422,
    );
  });
});
