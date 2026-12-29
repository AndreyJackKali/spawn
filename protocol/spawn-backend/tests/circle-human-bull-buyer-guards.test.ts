import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import { CircleHumanBullBuyer } from "../src/external-work/circle-human-bull-buyer";

function makeMemorySql(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return { exec: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => db.prepare(q).all(...(p as any[])) as T[] };
}

it("rejects non-bindable orderId, step, revoked Proxy, and malformed grantId before touching SQLite", async () => {
  const sql = makeMemorySql();
  const atomic = <T>(fn: () => T) => fn();
  const orders = new BullFundedOrderStore(sql, atomic);
  const buyer = new BullBaseBuyerWalletJournal(sql, atomic, orders);
  const mandates = { verifiedScope: () => null } as any;
  const wallets = { withVerifiedBoundSession: async () => null } as any;
  const human = new CircleHumanBullBuyer(sql, atomic, buyer, wallets, mandates);

  await expect(human.create("s", "order-1", {} as any, "grant-1")).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED" && e.status === 409,
  );

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  await expect(human.presentation("s", revoked.proxy as any, "approve", "grant-1")).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED" && e.status === 409,
  );

  await expect(
    human.retainResult("s", "order-1", {} as any, "grant-1", "11111111-1111-1111-1111-111111111111", "0x02"),
  ).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED" && e.status === 409,
  );

  for (const grantId of [{}, "", "_grant", "grant 1", "g".repeat(161)]) {
    await expect(human.create("s", "order-1", "approve", grantId as any)).rejects.toSatisfy(
      (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_COMPOSED_AUTHORITY_REQUIRED" && e.status === 409,
    );
  }
});

it.each(["grant:1", "g.1", "g".repeat(160)])("passes valid grant %s unchanged to mandate verification", async grantId => {
  const request = {};
  const buyer = { read: () => ({ request }) } as any;
  const verifiedScope = vi.fn(() => null);
  const human = new CircleHumanBullBuyer(makeMemorySql(), fn => fn(), buyer, {} as any, { verifiedScope } as any);
  await expect(human.create("s", "order-1", "approve", grantId)).rejects.toMatchObject({
    code: "BULL_CIRCLE_COMPOSED_AUTHORITY_REQUIRED",
  });
  expect(verifiedScope).toHaveBeenCalledWith("s", grantId, request);
});

it("fails closed with 409 DomainError when bound.credentials is null, revoked Proxy, Array-backed, or prototype-inherited", async () => {
  const sql = makeMemorySql();
  const atomic = <T>(fn: () => T) => fn();
  const sender = "0x1111111111111111111111111111111111111111";
  const fakeBuyer = {
    read: () => ({
      request: {
        request_id: "sha256:" + "a".repeat(64),
        sender,
        unsigned_transaction: "0x02deadbeef",
      },
    }),
  } as any;
  const scope = {
    ownerId: "owner-1",
    installationId: "inst-1",
    hostId: "host-1",
    epoch: 1,
    grantId: "grant-1",
    enrollmentRef: "enroll-1",
    wallet: sender,
  };
  const mandates = { verifiedScope: () => scope } as any;
  const validEnrollment = {
    blockchain: "EVM",
    accountType: "EOA",
    ownerId: "owner-1",
    enrollmentRef: "enroll-1",
    walletAddress: sender,
    providerUserId: "user-1",
    walletId: "wallet-1",
  };

  const revokedCreds = Proxy.revocable({ apiKey: "k", userToken: "t", encryptionKey: "e" }, {});
  revokedCreds.revoke();
  const badCredentialsCases: unknown[] = [
    null,
    revokedCreds.proxy,
    Object.assign([], { apiKey: "k", userToken: "t", encryptionKey: "e" }),
    Object.create({ apiKey: "k", userToken: "t", encryptionKey: "e" }),
    {
      apiKey: "k",
      get userToken() {
        return "t";
      },
      encryptionKey: "e",
    },
  ];

  for (const badCreds of badCredentialsCases) {
    const wallets = {
      withVerifiedBoundSession: async (_s: string, fn: (bound: any) => Promise<unknown>) =>
        fn({
          enrollment: validEnrollment,
          credentials: badCreds,
          assertCurrent: () => {},
          fetch: async () => new Response(),
          refresh: async () => {},
        }),
    } as any;
    const human = new CircleHumanBullBuyer(sql, atomic, fakeBuyer, wallets, mandates);
    await expect(human.create("s", "order-1", "approve", "grant-1")).rejects.toSatisfy(
      (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_COMPOSED_AUTHORITY_REQUIRED" && e.status === 409,
    );
  }
});
