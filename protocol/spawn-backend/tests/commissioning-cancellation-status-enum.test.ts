import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { cancellationStatus } from "../src/commissioning/protocol";

function capture(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("cancellationStatus phase and budget domain validation", () => {
  it("rejects unrecognized phase values with COMMISSION_CONTRACT_INVALID (422) instead of treating them as pre-dispatch", () => {
    for (const badPhase of ["in_progress", "settling", "delivered ", " queued", "QUEUED", "unknown"]) {
      const err = capture(() =>
        cancellationStatus({ phase: badPhase, budget: "held", authorization: "active" } as never, false),
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }
  });

  it("rejects unrecognized budget values with COMMISSION_CONTRACT_INVALID (422) instead of rewriting to release_pending", () => {
    for (const badBudget of ["locked", "disputed", "settled ", " held", "HELD"]) {
      const err = capture(() =>
        cancellationStatus({ phase: "quoted", budget: badBudget, authorization: "active" } as never, false),
      );
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("COMMISSION_CONTRACT_INVALID");
      expect((err as DomainError).status).toBe(422);
    }
  });

  it("preserves valid pre-dispatch, post-dispatch, terminal, and delivered transitions", () => {
    expect(
      cancellationStatus({ phase: "quoted", budget: "held", authorization: "active" } as never, false),
    ).toMatchObject({ phase: "cancelled", authorization: "revoked", budget: "release_pending" });

    expect(
      cancellationStatus({ phase: "executing", budget: "held", authorization: "active" } as never, false),
    ).toMatchObject({ phase: "cancel_pending", authorization: "revoked", budget: "held" });

    expect(
      cancellationStatus({ phase: "running", budget: "held", authorization: "active" } as never, false),
    ).toMatchObject({ phase: "cancel_pending", authorization: "revoked", budget: "held" });

    expect(
      cancellationStatus({ phase: "failed", budget: "settled", authorization: "revoked" } as never, true),
    ).toMatchObject({ phase: "failed", authorization: "revoked", budget: "settled" });

    const deliveredErr = capture(() =>
      cancellationStatus({ phase: "delivered", budget: "settled", authorization: "revoked" } as never, true),
    );
    expect(deliveredErr).toBeInstanceOf(DomainError);
    expect((deliveredErr as DomainError).code).toBe("ALREADY_DELIVERED");
    expect((deliveredErr as DomainError).status).toBe(409);
  });
});
