import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { retainedTermsSchema } from "../src/commissioning/contracts";
import {
  cancellationStatus,
  commissionOperationDigest,
  createServiceCard,
  validateCandidateManifest,
  validateCommissionAcceptance,
  validateCommissionQuote,
  validateCommissionReview,
  validateCommissionTerms,
} from "../src/commissioning/protocol";

// Self-contained: the room_service.v1 card and work_order.v1 rules only.
// No storage, funding or provider. Published with SPAWN's open protocol code.
const h = (c: string) => "sha256:" + c.repeat(64);
const offer = {
  offer_id: "offer_1",
  offer_version: 2,
  agent_id: "agent_contact",
  agent_version: 3,
  enabled: true,
  accepted_input_schema: "brief_v1",
  max_request_bytes: 4096,
  max_run_micro_usd: "500000",
} as never;
const capability = { name: "research.cited_findings", available: true, reason: null } as never;
const publication = {
  service_id: "svc_1",
  version: 1,
  room_id: "room_a",
  name: "Cited research",
  description: "Findings from supplied sources only.",
  contact_public_agent_id: "agent_contact",
  capability: "research.cited_findings",
  output_schemas: ["markdown_v1"],
  cancellation_terms_hash: h("c"),
};
const card = () => createServiceCard(publication, offer, capability);
const now = 1_000_000;
function capture(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function terms(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: "work_order.v1",
    order_id: "order_1",
    root_objective_id: "objective_1",
    parent_order_id: null,
    requester_room_id: "room_b",
    submitting_role_id: "role_1",
    recipient_service_id: "svc_1",
    service_card_hash: hash(card()),
    capability: "research.cited_findings",
    brief: "Summarize the supplied sources.",
    inputs: [],
    deliverables: [{ name: "report", schema: "markdown_v1", required: true }],
    acceptance_tests: ["Every claim cites a supplied source."],
    allowed_tools: [],
    model_route_ids: ["route_1"],
    allowed_child_service_ids: [],
    dependency_plan_hash: h("d"),
    execution_policy_hash: h("e"),
    limits: {
      max_micro_usd: "400000",
      max_turns: 4,
      max_tool_calls: 0,
      max_depth: 0,
      max_revisions: 1,
      max_output_bytes: 65536,
      max_input_tokens: 10000,
      max_output_tokens: 4000,
      max_media_duration_ms: 0,
      max_storage_bytes: 0,
      max_concurrent_effects: 1,
    },
    payer: "recipient",
    reservation_scope: "order_lifetime",
    settlement_rule: "verified_usage",
    payer_policy_hash: h("1"),
    export_policy_hash: h("2"),
    retention_policy_hash: h("3"),
    cancellation_terms_hash: h("c"),
    permitted_subprocessor_ids: [],
    partial_delivery_allowed: false,
    independent_review_required: true,
    deadline_at: now + 3_600_000,
    ...overrides,
  };
}

describe("room service card", () => {
  it("publishes only listed fields and takes its limits from the offer", () => {
    expect(card()).toMatchObject({
      schema_version: "room_service.v1",
      offer_id: "offer_1",
      max_run_micro_usd: "500000",
      availability: "available",
      unavailable_reason: null,
    });
    expect(createServiceCard({ ...publication, secret: "x" } as never, offer, capability)).not.toHaveProperty("secret");
  });

  it("is unavailable when the offer is off, and refuses a mismatched contact", () => {
    expect(createServiceCard(publication, { ...(offer as object), enabled: false } as never, capability))
      .toMatchObject({ availability: "unavailable", unavailable_reason: "OFFER_DISABLED" });
    expect(() => createServiceCard({ ...publication, contact_public_agent_id: "other" }, offer, capability)).toThrow();
  });

  it("rejects a missing publication, offer or capability with DomainError instead of TypeError", () => {
    for (const missing of [null, undefined, [], "row"]) {
      for (const caught of [
        capture(() => createServiceCard(missing as never, offer, capability)),
        capture(() => createServiceCard(publication, missing as never, capability)),
      ]) {
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
        expect((caught as DomainError).status).toBe(422);
      }
    }
    // A room without the published capability is the documented mismatch, not a crash.
    for (const missing of [null, undefined, {}, [], "capability"]) {
      const caught = capture(() => createServiceCard(publication, offer, missing as never));
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CAPABILITY_MISMATCH");
      expect((caught as DomainError).status).toBe(409);
    }
  });
});

describe("work order terms", () => {
  it("accepts terms bound to the current card", () => {
    expect(validateCommissionTerms(terms(), card(), now).order_id).toBe("order_1");
  });

  it.each([
    ["a stale card", { service_card_hash: h("f") }],
    ["changed cancellation terms", { cancellation_terms_hash: h("9") }],
    ["an expired deadline", { deadline_at: now - 1 }],
    ["a budget above the card's cap", { limits: { ...terms().limits, max_micro_usd: "600000" } }],
    ["an unsupported deliverable", { deliverables: [{ name: "report", schema: "pdf_v1", required: true }] }],
    ["no required deliverable", { deliverables: [{ name: "report", schema: "markdown_v1", required: false }] }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => validateCommissionTerms(terms(overrides), card(), now)).toThrow();
  });

  it("rejects terms for an unavailable provider", () => {
    const off = createServiceCard(publication, { ...(offer as object), enabled: false } as never, capability);
    expect(() => validateCommissionTerms(terms({ service_card_hash: hash(off) }), off, now)).toThrow();
  });
});

describe("quotes", () => {
  const accepted = () => validateCommissionTerms(terms(), card(), now);
  const quote = (overrides: Record<string, unknown> = {}) => ({
    schema_version: "commission_quote.v1",
    quote_id: "quote_1",
    version: 1,
    order_id: "order_1",
    terms_hash: hash(accepted()),
    price_revision: "price_1",
    charge_max_micro_usd: "300000",
    cost_max_micro_usd: "250000",
    issued_at: now - 1,
    expires_at: now + 60_000,
    ...overrides,
  });

  it("accepts a quote bound to the terms and gives a stable operation digest", () => {
    const checked = validateCommissionQuote(quote(), accepted(), now);
    expect(commissionOperationDigest(accepted(), checked)).toBe(commissionOperationDigest(accepted(), checked));
  });

  it.each([
    ["a quote for other terms", { terms_hash: h("a") }],
    ["an expired quote", { expires_at: now }],
    ["a charge above the order budget", { charge_max_micro_usd: "450000" }],
    ["an unfunded quote (cost above charge)", { cost_max_micro_usd: "350000" }],
  ])("rejects %s", (_name, overrides) => {
    expect(() => validateCommissionQuote(quote(overrides), accepted(), now)).toThrow();
  });
});

describe("cancellation", () => {
  const status = (phase: string, budget: string) => ({ phase, budget, authorization: "granted" }) as never;
  it("cancels before dispatch and releases the reservation", () => {
    expect(cancellationStatus(status("quoted", "reserved"), false)).toMatchObject({
      phase: "cancelled", authorization: "revoked", budget: "release_pending",
    });
  });
  it("waits for settlement after dispatch, and never cancels a delivered order", () => {
    expect(cancellationStatus(status("running", "reserved"), true)).toMatchObject({ phase: "cancel_pending", budget: "reserved" });
    expect(() => cancellationStatus(status("delivered", "settled"), false)).toThrow();
  });
  it("preserves cancel_pending and unsettled budget when re-cancelled with dispatchCommitted=false", () => {
    expect(cancellationStatus(status("cancel_pending", "reserved"), false)).toMatchObject({
      phase: "cancel_pending",
      authorization: "revoked",
      budget: "reserved",
    });
  });
});

describe("acceptance validation", () => {
  it("rejects non-array receipts with DomainError APPROVAL_REQUIRED instead of TypeError", () => {
    const c = card();
    const accepted = validateCommissionTerms(terms(), c, now);
    const checkedQuote = validateCommissionQuote(
      {
        schema_version: "commission_quote.v1",
        quote_id: "quote_1",
        version: 1,
        order_id: "order_1",
        terms_hash: hash(accepted),
        price_revision: "price_1",
        charge_max_micro_usd: "300000",
        cost_max_micro_usd: "250000",
        issued_at: now - 1,
        expires_at: now + 60_000,
      },
      accepted,
      now,
    );
    const current = {
      card: c,
      terms_hash: hash(accepted),
      grant_epoch: 1,
      requester_approver_id: "approver_req",
      recipient_approver_id: "approver_rec",
      requester_authority_revision: 1,
      recipient_authority_revision: 1,
      revoked: false,
      inputs_authorized: true,
      tools_and_routes_authorized: true,
      payer_authorized: true,
    };
    for (const badReceipts of [null, undefined, { length: 2 }, "ab"]) {
      let caught: unknown;
      try {
        validateCommissionAcceptance(accepted, checkedQuote, badReceipts as never, current, now);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("APPROVAL_REQUIRED");
      expect((caught as DomainError).status).toBe(403);
    }
  });

  it.each([-Infinity, -1, NaN, Infinity, 100.5, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid now timestamp (%s) in terms, quote, and acceptance validation",
    (badNow) => {
      const c = card();
      const expiredTerms = terms({ deadline_at: 0 });
      for (const fn of [
        () => validateCommissionTerms(expiredTerms, c, badNow),
        () =>
          validateCommissionQuote(
            {
              schema_version: "commission_quote.v1",
              quote_id: "quote_1",
              version: 1,
              order_id: "order_1",
              terms_hash: hash(validateCommissionTerms(terms(), c, now)),
              price_revision: "price_1",
              charge_max_micro_usd: "300000",
              cost_max_micro_usd: "250000",
              issued_at: now - 1,
              expires_at: now + 60_000,
            },
            validateCommissionTerms(terms(), c, now),
            badNow,
          ),
        () =>
          validateCommissionAcceptance(
            validateCommissionTerms(terms(), c, now),
            validateCommissionQuote(
              {
                schema_version: "commission_quote.v1",
                quote_id: "quote_1",
                version: 1,
                order_id: "order_1",
                terms_hash: hash(validateCommissionTerms(terms(), c, now)),
                price_revision: "price_1",
                charge_max_micro_usd: "300000",
                cost_max_micro_usd: "250000",
                issued_at: now - 1,
                expires_at: now + 60_000,
              },
              validateCommissionTerms(terms(), c, now),
              now,
            ),
            [],
            {
              card: c,
              terms_hash: hash(validateCommissionTerms(terms(), c, now)),
              grant_epoch: 1,
              requester_approver_id: "approver_req",
              recipient_approver_id: "approver_rec",
              requester_authority_revision: 1,
              recipient_authority_revision: 1,
              revoked: false,
              inputs_authorized: true,
              tools_and_routes_authorized: true,
              payer_authorized: true,
            },
            badNow,
          ),
      ]) {
        let caught: unknown;
        try {
          fn();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code).toBe("COMMISSION_TIME_INVALID");
        expect((caught as DomainError).status).toBe(422);
      }
    },
  );

  it("rejects non-object current authority with DomainError instead of TypeError", () => {
    const c = card();
    const accepted = validateCommissionTerms(terms(), c, now);
    const checkedQuote = validateCommissionQuote(
      {
        schema_version: "commission_quote.v1",
        quote_id: "quote_1",
        version: 1,
        order_id: "order_1",
        terms_hash: hash(accepted),
        price_revision: "price_1",
        charge_max_micro_usd: "300000",
        cost_max_micro_usd: "250000",
        issued_at: now - 1,
        expires_at: now + 60_000,
      },
      accepted,
      now,
    );
    for (const badCurrent of [null, undefined, [], "authority"]) {
      let caught: unknown;
      try {
        validateCommissionAcceptance(accepted, checkedQuote, [], badCurrent as never, now);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((caught as DomainError).status).toBe(422);
    }
  });

  it("rejects non-object currentReviewer in validateCommissionReview with DomainError instead of TypeError", () => {
    const c = card();
    const accepted = validateCommissionTerms(terms(), c, now);
    const manifest = {
      schema_version: "commission_manifest.v1" as const,
      order_id: accepted.order_id,
      terms_hash: hash(accepted),
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
      items: [
        {
          deliverable_name: "report",
          schema: "markdown_v1",
          artifact_id: "art_1",
          artifact_revision: 1,
          content_hash: h("1"),
          byte_length: 128,
          mime_type: "text/markdown",
          license_hash: h("2"),
          provenance_hash: h("3"),
        },
      ],
      checks: [
        {
          acceptance_test: "Every claim cites a supplied source.",
          passed: true,
          evidence_hash: h("4"),
        },
      ],
    };
    const review = {
      review_id: "rev_1",
      order_id: accepted.order_id,
      manifest_hash: hash(manifest),
      reviewer_agent_id: "agent_rev",
      reviewer_agent_version: 1,
      decision: "approve" as const,
      evidence_hash: h("5"),
      reason: "All checks passed.",
    };
    for (const badReviewer of [null, undefined, [], "reviewer"]) {
      let caught: unknown;
      try {
        validateCommissionReview(review, manifest, accepted, badReviewer as never, 0);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("REVIEW_AUTHORITY_REQUIRED");
      expect((caught as DomainError).status).toBe(403);
    }
  });

  it("fails closed when authority or reviewer boolean flags are missing or non-boolean", () => {
    const c = card();
    const accepted = validateCommissionTerms(terms(), c, now);
    const checkedQuote = validateCommissionQuote(
      {
        schema_version: "commission_quote.v1",
        quote_id: "quote_1",
        version: 1,
        order_id: "order_1",
        terms_hash: hash(accepted),
        price_revision: "price_1",
        charge_max_micro_usd: "300000",
        cost_max_micro_usd: "250000",
        issued_at: now - 1,
        expires_at: now + 60_000,
      },
      accepted,
      now,
    );
    const digest = commissionOperationDigest(accepted, checkedQuote);
    const receipts = [
      {
        approval_id: "app_req",
        side: "requester" as const,
        approver_id: "approver_req",
        authority_revision: 1,
        grant_epoch: 1,
        operation_digest: digest,
        nonce: "nonce_req",
        decision: "approved" as const,
        issued_at: now - 1,
        expires_at: now + 30_000,
      },
      {
        approval_id: "app_rec",
        side: "recipient" as const,
        approver_id: "approver_rec",
        authority_revision: 1,
        grant_epoch: 1,
        operation_digest: digest,
        nonce: "nonce_rec",
        decision: "approved" as const,
        issued_at: now - 1,
        expires_at: now + 30_000,
      },
    ];
    const validCurrent = {
      card: c,
      terms_hash: hash(accepted),
      grant_epoch: 1,
      requester_approver_id: "approver_req",
      recipient_approver_id: "approver_rec",
      requester_authority_revision: 1,
      recipient_authority_revision: 1,
      revoked: false,
      inputs_authorized: true,
      tools_and_routes_authorized: true,
      payer_authorized: true,
    };
    expect(validateCommissionAcceptance(accepted, checkedQuote, receipts, validCurrent, now)).toBe(digest);

    for (const [override, code] of [
      [{ revoked: undefined }, "GRANT_REVOKED"],
      [{ revoked: "" }, "GRANT_REVOKED"],
      [{ inputs_authorized: "false" }, "EXPORT_GRANT_REQUIRED"],
      [{ tools_and_routes_authorized: "false" }, "POLICY_DENIED"],
      [{ payer_authorized: 1 }, "PAYER_REQUIRED"],
    ] as const) {
      expect(() =>
        validateCommissionAcceptance(accepted, checkedQuote, receipts, { ...validCurrent, ...override } as never, now),
      ).toThrow(code);
    }

    // Two receipts are two-party approval: one approver signing both the
    // requester and recipient sides (distinct approval ids and nonces, and
    // a resolver naming that same approver for both sides) is not.
    expect(() =>
      validateCommissionAcceptance(
        accepted,
        checkedQuote,
        receipts.map((receipt) => ({ ...receipt, approver_id: "approver_req" })),
        { ...validCurrent, recipient_approver_id: "approver_req" },
        now,
      ),
    ).toThrow("APPROVAL_REQUIRED");

    const manifest = {
      schema_version: "commission_manifest.v1" as const,
      order_id: accepted.order_id,
      terms_hash: hash(accepted),
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
      items: [
        {
          deliverable_name: "report",
          schema: "markdown_v1",
          artifact_id: "art_1",
          artifact_revision: 1,
          content_hash: h("1"),
          byte_length: 128,
          mime_type: "text/markdown",
          license_hash: h("2"),
          provenance_hash: h("3"),
        },
      ],
      checks: [
        {
          acceptance_test: "Every claim cites a supplied source.",
          passed: true,
          evidence_hash: h("4"),
        },
      ],
    };
    const review = {
      review_id: "rev_1",
      order_id: accepted.order_id,
      manifest_hash: hash(manifest),
      reviewer_agent_id: "agent_rev",
      reviewer_agent_version: 1,
      decision: "approve" as const,
      evidence_hash: h("5"),
      reason: "All checks passed.",
    };
    const reviewer = {
      agent_id: "agent_rev",
      agent_version: 1,
      evidence_verified: "false",
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
    };
    expect(() => validateCommissionReview(review, manifest, accepted, reviewer as never, 0)).toThrow(
      "REVIEW_AUTHORITY_REQUIRED",
    );
  });
});

describe("retained terms (prior-writer) lifecycle", () => {
  // A work order the prior writer accepted: its brief and acceptance test
  // render blank, so the strict new-write schema rejects them — but the
  // order was valid when written, and the lifecycle must still carry it
  // through quote, digest, acceptance, manifest and review without
  // rewriting its text or changing its digest (rndrntwrk review on #1153).
  const retained = (currentCard = card()) =>
    retainedTermsSchema.parse(
      terms({ brief: "\u2800", acceptance_tests: ["\u115f"], service_card_hash: hash(currentCard) }),
    );
  const quoteFor = (checked: ReturnType<typeof retained>) => ({
    schema_version: "commission_quote.v1",
    quote_id: "quote_1",
    version: 1,
    order_id: "order_1",
    terms_hash: hash(checked),
    price_revision: "price_1",
    charge_max_micro_usd: "300000",
    cost_max_micro_usd: "250000",
    issued_at: now - 1,
    expires_at: now + 60_000,
  });

  it("rejects prior-writer blank-only terms at the new-write boundary, but the retained schema reads them unchanged", () => {
    const raw = terms({ brief: "\u2800", acceptance_tests: ["\u115f"] });
    expect(() => validateCommissionTerms(raw, card(), now)).toThrow();
    const parsed = retainedTermsSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.brief).toBe("\u2800");
      expect(parsed.data.acceptance_tests).toEqual(["\u115f"]);
    }
  });

  it.each(["current", "prior-writer"] as const)("carries prior-writer terms through the lifecycle with a %s service card and unchanged digest", (profile) => {
    const currentCard = profile === "prior-writer"
      ? { ...card(), name: "\u2800", description: "\u115f" }
      : card();
    const originalCard = structuredClone(currentCard);
    if (profile === "prior-writer") {
      expect(() => createServiceCard({ ...publication, name: currentCard.name, description: currentCard.description }, offer, capability))
        .toThrow("COMMISSION_CONTRACT_INVALID");
    }
    const checked = retained(currentCard);
    const checkedQuote = validateCommissionQuote(quoteFor(checked), checked, now);
    const digest = commissionOperationDigest(checked, checkedQuote);
    expect(commissionOperationDigest(checked, checkedQuote)).toBe(digest);
    // The digest is computed over the exact retained text: no rewrite.
    expect(digest).toBe(
      hash({
        schema_version: "commission_acceptance.v1",
        terms: checked,
        quote: checkedQuote,
      }),
    );
    const receipts = [
      {
        approval_id: "app_req",
        side: "requester" as const,
        approver_id: "approver_req",
        authority_revision: 1,
        grant_epoch: 1,
        operation_digest: digest,
        nonce: "nonce_req",
        decision: "approved" as const,
        issued_at: now - 1,
        expires_at: now + 30_000,
      },
      {
        approval_id: "app_rec",
        side: "recipient" as const,
        approver_id: "approver_rec",
        authority_revision: 1,
        grant_epoch: 1,
        operation_digest: digest,
        nonce: "nonce_rec",
        decision: "approved" as const,
        issued_at: now - 1,
        expires_at: now + 30_000,
      },
    ];
    const current = {
      card: currentCard,
      terms_hash: hash(checked),
      grant_epoch: 1,
      requester_approver_id: "approver_req",
      recipient_approver_id: "approver_rec",
      requester_authority_revision: 1,
      recipient_authority_revision: 1,
      revoked: false,
      inputs_authorized: true,
      tools_and_routes_authorized: true,
      payer_authorized: true,
    };
    expect(validateCommissionAcceptance(checked, checkedQuote, receipts, current, now)).toBe(digest);
    expect(currentCard).toEqual(originalCard);
    expect(checked.service_card_hash).toBe(hash(originalCard));
    expect(validateCommissionTerms(terms({ service_card_hash: hash(currentCard) }), currentCard, now).service_card_hash)
      .toBe(hash(originalCard));
    expect(() => validateCommissionAcceptance(checked, checkedQuote, receipts, {
      ...current, card: { ...currentCard, name: "Revised service" },
    }, now)).toThrow("SERVICE_CARD_STALE");
    const manifest = {
      schema_version: "commission_manifest.v1" as const,
      order_id: checked.order_id,
      terms_hash: hash(checked),
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
      items: [
        {
          deliverable_name: "report",
          schema: "markdown_v1",
          artifact_id: "art_1",
          artifact_revision: 1,
          content_hash: h("1"),
          byte_length: 128,
          mime_type: "text/markdown",
          license_hash: h("2"),
          provenance_hash: h("3"),
        },
      ],
      checks: [
        {
          acceptance_test: "\u115f",
          passed: true,
          evidence_hash: h("4"),
        },
      ],
    };
    const checkedManifest = validateCandidateManifest(manifest, checked);
    const review = {
      review_id: "rev_1",
      order_id: checked.order_id,
      manifest_hash: hash(checkedManifest),
      reviewer_agent_id: "agent_rev",
      reviewer_agent_version: 1,
      decision: "approve" as const,
      evidence_hash: h("5"),
      reason: "All checks passed.",
    };
    const reviewer = {
      agent_id: "agent_rev",
      agent_version: 1,
      evidence_verified: true,
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
    };
    expect(validateCommissionReview(review, manifest, checked, reviewer, 0).decision).toBe("approve");
  });
});

describe("candidate completeness follows the accepted partial-delivery terms", () => {
  const cases = [
    { name: "complete non-partial order", partial: false, items: ["report", "appendix"], allowed: true },
    { name: "non-partial order missing optional appendix", partial: false, items: ["report"], allowed: false },
    { name: "non-partial order missing required report", partial: false, items: ["appendix"], allowed: false },
    { name: "complete partial-enabled order", partial: true, items: ["report", "appendix"], allowed: true },
    { name: "partial-enabled order missing optional appendix", partial: true, items: ["report"], allowed: true },
    { name: "partial-enabled order missing required report", partial: true, items: ["appendix"], allowed: false },
  ];

  function candidate(partial: boolean, names: string[]) {
    const accepted = validateCommissionTerms(
      terms({
        partial_delivery_allowed: partial,
        deliverables: [
          { name: "report", schema: "markdown_v1", required: true },
          { name: "appendix", schema: "markdown_v1", required: false },
        ],
      }),
      card(),
      now,
    );
    const manifest = {
      schema_version: "commission_manifest.v1" as const,
      order_id: accepted.order_id,
      terms_hash: hash(accepted),
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
      items: names.map((name) => ({
        deliverable_name: name,
        schema: "markdown_v1",
        artifact_id: `art_${name}`,
        artifact_revision: 1,
        content_hash: h("1"),
        byte_length: 128,
        mime_type: "text/markdown",
        license_hash: h("2"),
        provenance_hash: h("3"),
      })),
      checks: [{
        acceptance_test: accepted.acceptance_tests[0],
        passed: true,
        evidence_hash: h("4"),
      }],
    };
    const review = {
      review_id: "rev_1",
      order_id: accepted.order_id,
      manifest_hash: hash(manifest),
      reviewer_agent_id: "agent_rev",
      reviewer_agent_version: 1,
      decision: "approve" as const,
      evidence_hash: h("5"),
      reason: "All checks passed.",
    };
    const reviewer = {
      agent_id: "agent_rev",
      agent_version: 1,
      evidence_verified: true,
      attempt_id: "attempt_1",
      executor_agent_id: "agent_exec",
      executor_agent_version: 1,
    };
    return { accepted, manifest, review, reviewer };
  }

  it.each(cases)("validates a candidate for $name", ({ partial, items, allowed }) => {
    const { accepted, manifest } = candidate(partial, items);
    const validate = () => validateCandidateManifest(manifest, accepted);
    if (allowed) {
      expect(validate()).toEqual(manifest);
    } else {
      const error = capture(validate);
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: "DELIVERABLE_MISSING", status: 422 });
    }
  });

  it.each(cases)("rechecks completeness before review approval for $name", ({ partial, items, allowed }) => {
    const { accepted, manifest, review, reviewer } = candidate(partial, items);
    const validate = () => validateCommissionReview(review, manifest, accepted, reviewer, 0);
    if (allowed) {
      expect(validate()).toEqual(review);
    } else {
      const error = capture(validate);
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toMatchObject({ code: "DELIVERABLE_MISSING", status: 422 });
    }
  });
});
