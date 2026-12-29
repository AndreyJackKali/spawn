import { describe, expect, it } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullPeerCommissions, type PeerCommissionRequest } from "../src/external-work/bull-peer-commission";
import { TestSql } from "./sql";

const validRequest: PeerCommissionRequest = {
  parent_order_id: "parent-order",
  stage_id: "review-edit",
  stage_revision: 3,
  buyer: {
    project_id: "project-buyer",
    installation_id: "buyer",
    room_id: "room-buyer",
  },
  provider: {
    project_id: "project-provider",
    installation_id: "seller",
    room_id: "room-provider",
  },
  selected_input: {
    artifact_id: "artifact-1",
    revision: 1,
    content_hash: hash("content"),
    export_grant_id: "grant-1",
    export_grant_epoch: 4,
    license_hash: hash("license"),
    classification: "private",
  },
  service_revision: hash("service revision"),
  max_micro_usdc: "25000000",
};

function makeTerms(overrides: Record<string, unknown> = {}) {
  return {
    order_id: "child-order-1",
    buyer_installation: "buyer",
    seller_installation: "seller",
    service_revision: validRequest.service_revision,
    peer_request_digest: hash(validRequest),
    chain: "base",
    currency: "usdc",
    amount_micro: "1000",
    ...overrides,
  } as any;
}

function makeCommissions(observed: string[] = []) {
  const sql = new TestSql();
  const comm = new BullPeerCommissions(sql, (fn) => fn(), {
    canCommission: (_, terms) => { observed.push(terms.amount_micro); return true; },
    reserveBudget: (_, terms) => { observed.push(terms.amount_micro); return true; },
    canReleaseInput: () => true,
    canReceive: () => true,
    canReconcileRefund: () => true,
    applyRefund: () => true,
    apply: () => true,
  });
  return comm;
}

describe("BullPeerCommissions terms, childOrderId, and artifact source guards", () => {
  it("uses the validated amount for authorization, reservation and the replay digest", () => {
    const observed: string[] = [];
    const comm = makeCommissions(observed);
    let reads = 0;
    const terms = {
      ...makeTerms(),
      get amount_micro() { return ++reads === 1 ? "1000" : "99999999"; },
    };
    expect(comm.bind(validRequest, terms)).toBe("child-order-1");
    expect(observed).toEqual(["1000", "1000"]);
    expect(reads).toBe(1);
    expect(comm.bind(validRequest, makeTerms())).toBe("child-order-1");
  });

  it("bind rejects null, non-object, revoked Proxy, non-canonical amount_micro (hex/whitespace/invalid), and invalid order_id with 409 BULL_PEER_TERMS_MISMATCH", () => {
    const comm = makeCommissions();
    const { proxy: revoked, revoke } = Proxy.revocable(makeTerms(), {});
    revoke();

    for (const badTerms of [
      null,
      undefined,
      [],
      revoked,
      makeTerms({ amount_micro: "not-a-number" }),
      makeTerms({ amount_micro: "0x10" }),
      makeTerms({ amount_micro: " 100 " }),
      makeTerms({ amount_micro: "+100" }),
      makeTerms({ amount_micro: "0100" }),
      makeTerms({ amount_micro: 100 }),
      makeTerms({ order_id: {} }),
      makeTerms({ order_id: null }),
      makeTerms({ order_id: "bad/id" }),
    ]) {
      let caught: unknown;
      try {
        comm.bind(validRequest, badTerms);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("BULL_PEER_TERMS_MISMATCH");
      expect((caught as DomainError).status).toBe(409);
    }

    expect(comm.bind(validRequest, makeTerms())).toBe("child-order-1");
  });

  it("methods resolving childOrderId fail closed with 404 BULL_PEER_ORDER_UNKNOWN on non-bindable/invalid childOrderId", async () => {
    const comm = makeCommissions();
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();

    for (const badId of [null, undefined, {}, [], revoked, "bad/id"]) {
      let caught: unknown;
      try {
        await comm.releaseInput(
          badId as any,
          { installation_id: "seller" } as any,
          async () => null,
          async () => new Uint8Array([1]),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("BULL_PEER_ORDER_UNKNOWN");
      expect((caught as DomainError).status).toBe(404);
    }
  });
});

it("snapshots nested fee evidence and gives both callbacks the immutable approved data", () => {
  const sql = new TestSql();
  const fee = { fee_wei: "1", expires_at_seconds: 1800000000, signature: "fixture" };
  const original = makeTerms({ fee_quote: fee });
  const expected = structuredClone(original);
  let reservations = 0;
  const comm = new BullPeerCommissions(sql, fn => sql.transaction(fn), {
    canCommission: (request, terms) => {
      expect(Object.isFrozen(request)).toBe(true);
      expect(Object.isFrozen(request.selected_input)).toBe(true);
      expect(Object.isFrozen(terms)).toBe(true);
      expect(Object.isFrozen(terms.fee_quote)).toBe(true);
      // A host-side callback must not be able to change the original bound digest.
      fee.fee_wei = "999";
      expect(terms.fee_quote?.fee_wei).toBe("1");
      return true;
    },
    reserveBudget: (_, terms) => {
      expect(terms.fee_quote?.fee_wei).toBe("1");
      reservations++;
      return true;
    },
    canReleaseInput: () => true, canReceive: () => true,
    canReconcileRefund: () => true, applyRefund: () => true, apply: () => true,
  });
  expect(comm.bind(validRequest, original)).toBe("child-order-1");
  expect(comm.bind(validRequest, expected)).toBe("child-order-1");
  expect(reservations).toBe(1);
});
