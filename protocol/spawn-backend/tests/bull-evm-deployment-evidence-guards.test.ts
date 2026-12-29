import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import {
  observeBullEvmDeployment,
  type BullDeploymentRpc,
} from "../src/external-work/bull-evm-deployment-evidence";

async function expectEvidenceMismatch(fn: () => Promise<unknown>) {
  try {
    await fn();
    expect.unreachable();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    expect((err as DomainError).code).toBe(
      "BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH",
    );
    expect((err as DomainError).status).toBe(409);
  }
}

describe("bull-evm-deployment-evidence input and rpc port guards", () => {
  it("fails closed with 409 BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH instead of retryable 503 when rpc ports are non-callable", async () => {
    let calls = 0;
    const validRpc: BullDeploymentRpc = async () => {
      calls++;
      return "0x1";
    };

    await expectEvidenceMismatch(() =>
      observeBullEvmDeployment(
        { chain: "robinhood" },
        null as unknown as BullDeploymentRpc,
        undefined as unknown as BullDeploymentRpc,
      ),
    );

    await expectEvidenceMismatch(() =>
      observeBullEvmDeployment(
        { chain: "robinhood" },
        validRpc,
        {} as unknown as BullDeploymentRpc,
      ),
    );
    expect(calls).toBe(0);
  });

  it("fails closed with 409 BULL_EVM_DEPLOYMENT_EVIDENCE_MISMATCH on revoked Proxy or throwing getter inputs and RPC responses", async () => {
    const rpcA: BullDeploymentRpc = async () => "0x1";
    const rpcB: BullDeploymentRpc = async () => "0x1";

    const revoked = Proxy.revocable({ chain: "robinhood" as const }, {});
    revoked.revoke();
    await expectEvidenceMismatch(() =>
      observeBullEvmDeployment(revoked.proxy, rpcA, rpcB),
    );

    const throwingInput = {
      get chain() {
        throw new Error("hostile chain getter");
      },
    };
    await expectEvidenceMismatch(() =>
      observeBullEvmDeployment(throwingInput as never, rpcA, rpcB),
    );

    let requestedBlock = false;
    let readNumber = false;
    const hostileHeaderRpc: BullDeploymentRpc = async (method) => {
      if (method === "eth_chainId") return "0x1237";
      if (method === "eth_getBlockByNumber") requestedBlock = true;
      return {
        get number() {
          readNumber = true;
          throw new Error("hostile header getter");
        },
      };
    };
    const okChainRpc: BullDeploymentRpc = async (method) => {
      if (method === "eth_chainId") return "0x1237";
      return {
        number: "0x0",
        hash: "0x" + "11".repeat(32),
        timestamp: "0x1",
      };
    };
    await expectEvidenceMismatch(() =>
      observeBullEvmDeployment(
        { chain: "robinhood" },
        hostileHeaderRpc,
        okChainRpc,
      ),
    );
    expect(requestedBlock).toBe(true);
    expect(readNumber).toBe(true);
  });
});

it("maps hostile thrown values to evidence mismatch without trusting the exception", async () => {
  let calls = 0;
  const rpcA: BullDeploymentRpc = async () => { calls++; return "0x1237"; };
  const rpcB: BullDeploymentRpc = async () => { calls++; return "0x1237"; };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const value of [revoked.proxy, new DomainError("BULL_EVM_DEPLOYMENT_UNAVAILABLE", 503, true)]) {
    await expectEvidenceMismatch(() => observeBullEvmDeployment({
      get chain() { throw value; },
    } as never, rpcA, rpcB));
  }
  expect(calls).toBe(0);
});
