import { expect, test } from "vitest";
import {
  correctionFenceAllows,
} from "../src/backroom-privacy/knowledge-correction-delivery";
import {
  applyRecipientCommand,
  initialRecipientState,
  recipientLocalReuse,
  type KnowledgeRecipientPort,
  type RecipientCommand,
  type RecipientScope,
  type RecipientState,
  type SourcePin,
} from "../src/backroom-privacy/knowledge-recipient-lifecycle";

const SCOPE: RecipientScope = { ownerId: "owner_1", projectId: "project_1", childId: "child_1" };
const hex = (c: string) => c.repeat(64);
const PIN: SourcePin = { releaseDigest: hex("a"), revisionDigest: hex("b") };
const CANDIDATE = PIN.revisionDigest;

// In-memory host: applies the transition and keeps the next state, nothing else.
function memoryPort(initial: RecipientState) {
  let state = initial;
  let transactions = 0;
  const port: KnowledgeRecipientPort = {
    async transact(_scope, _command, _key, _fingerprint, transition) {
      transactions++;
      const { next, reply } = transition(state);
      state = next;
      return reply;
    },
  };
  return { port, read: () => state, transactions: () => transactions };
}

const review = (id: string, epoch: number, predecessor: string | null, sources: SourcePin[], reviewReceipt: string): RecipientCommand => ({
  kind: "review",
  id,
  review: { candidate: CANDIDATE, predecessor, epoch, sources, reviewReceipt, verdict: "supports" },
});
const accept = (id: string, epoch: number, predecessor: string | null, reviewReceipt: string, revision: string): RecipientCommand => ({
  kind: "accept",
  id,
  candidate: CANDIDATE,
  predecessor,
  epoch,
  reviewReceipt,
  revision,
  acceptanceReceipt: hex(id === "accept-1" ? "3" : "4"),
  authorityReceipt: hex("5"),
});

test("a review without source pins is refused like an empty genesis", async () => {
  expect(() => initialRecipientState(CANDIDATE, [])).toThrow("INVALID_RECIPIENT_GENESIS");
  const host = memoryPort(initialRecipientState(CANDIDATE, [PIN]));
  await expect(applyRecipientCommand(host.port, SCOPE, review("review-1", 0, null, [], hex("1")))).resolves.toEqual({
    state: "refused",
    reason: "invalid",
  });
  expect(host.transactions()).toBe(0);
});

test("a retracted source cannot be re-accepted by dropping its pin from the review", async () => {
  const host = memoryPort(initialRecipientState(CANDIDATE, [PIN]));
  const first = hex("6");
  expect((await applyRecipientCommand(host.port, SCOPE, review("review-1", 0, null, [PIN], hex("1")))).state).toBe("reviewed");
  expect((await applyRecipientCommand(host.port, SCOPE, accept("accept-1", 0, null, hex("1"), first))).state).toBe("accepted");
  expect(recipientLocalReuse(host.read())).toBe(first);

  const retraction: RecipientCommand = {
    kind: "correction",
    id: "correction-1",
    target: PIN,
    noticeReceipt: hex("7"),
    authorityReceipt: hex("8"),
    correction: "retracted",
    replacement: null,
  };
  await expect(applyRecipientCommand(host.port, SCOPE, retraction)).resolves.toEqual({
    state: "correction_recorded",
    quarantined: true,
  });
  expect(recipientLocalReuse(host.read())).toBeNull();

  // Same retracted content, citing the pin: quarantined as designed.
  await expect(applyRecipientCommand(host.port, SCOPE, review("review-2", 1, first, [PIN], hex("2")))).resolves.toEqual({
    state: "refused",
    reason: "quarantined",
  });
  // Same content with the pin left out must not slip past the quarantine.
  await expect(applyRecipientCommand(host.port, SCOPE, review("review-3", 1, first, [], hex("2")))).resolves.toEqual({
    state: "refused",
    reason: "invalid",
  });
  const second = hex("9");
  await expect(applyRecipientCommand(host.port, SCOPE, accept("accept-2", 1, first, hex("2"), second))).resolves.toEqual({
    state: "refused",
    reason: "stale",
  });
  expect(recipientLocalReuse(host.read())).toBeNull();
});

test("the reuse fence never allows a sourceless revision either", () => {
  const status = { scope: SCOPE, candidate: CANDIDATE, epoch: 1, sources: [] as string[], state: "current" as const };
  expect(correctionFenceAllows({ scope: SCOPE, candidate: CANDIDATE, epoch: 1, sources: [] }, status)).toBe(false);
});

test("a supersede to an already-blocked pin cannot brick the genesis", async () => {
  const pinA: SourcePin = { releaseDigest: hex("a"), revisionDigest: hex("b") };
  const pinB: SourcePin = { releaseDigest: hex("c"), revisionDigest: hex("d") };
  const pinC: SourcePin = { releaseDigest: hex("e"), revisionDigest: hex("f") };
  const host = memoryPort(initialRecipientState(hex("1"), [pinA, pinB]));
  const correction = (
    id: string,
    target: SourcePin,
    kind: "retracted" | "superseded",
    replacement: SourcePin | null,
    notice: string,
    authority: string,
  ): RecipientCommand => ({
    kind: "correction",
    id,
    target,
    noticeReceipt: hex(notice),
    authorityReceipt: hex(authority),
    correction: kind,
    replacement,
  });

  // Retracting pinB blocks it and amends the genesis to [pinA] at epoch 1.
  expect(
    (await applyRecipientCommand(host.port, SCOPE, correction("correction-1", pinB, "retracted", null, "7", "8"))).state,
  ).toBe("correction_recorded");
  expect(host.read().epoch).toBe(1);
  expect(host.read().initialSources).toEqual([pinA]);
  expect(host.read().blocked).toEqual([pinB]);

  // The authorized correction still blocks pinA. It must not install
  // already-blocked pinB or leave the superseded pinA available.
  await expect(
    applyRecipientCommand(host.port, SCOPE, correction("correction-2", pinA, "superseded", pinB, "9", "0")),
  ).resolves.toEqual({ state: "correction_recorded", quarantined: true });
  expect(host.read().epoch).toBe(2);
  expect(host.read().initialSources).toEqual([]);
  expect(host.read().blocked).toEqual([pinA, pinB]);

  // The empty genesis retains the retired pin's vacancy, so an authorized
  // later supersede to an unblocked pin still works and can be reviewed.
  expect(
    (await applyRecipientCommand(host.port, SCOPE, correction("correction-3", pinA, "superseded", pinC, "2", "3"))).state,
  ).toBe("correction_recorded");
  expect(host.read().epoch).toBe(3);
  expect(host.read().initialSources).toEqual([pinC]);
  await expect(
    applyRecipientCommand(host.port, SCOPE, {
      kind: "review",
      id: "review-1",
      review: {
        candidate: hex("4"),
        predecessor: null,
        epoch: 3,
        sources: [pinC],
        reviewReceipt: hex("5"),
        verdict: "supports",
      },
    }),
  ).resolves.toEqual({ state: "reviewed", candidate: hex("4") });
});
