import { expect, test } from "vitest";
// @ts-expect-error -- untyped ESM module
import { createResearchParticipationAuthority } from "../src/core/research-participation-authority.mjs";

const digest = (n: number) => `sha256:${String(n).padStart(64, "0")}`;

function binding(side: string) {
  return {
    owner_id: `owner_${side}`,
    project_id: `project_${side}`,
    room_id: `room_${side}`,
    endpoint: { room_ref: `room_ref_${side}`, project_ref: `project_ref_${side}` },
    actor: { principal_ref: `principal_${side}`, installation_ref: null, agent_ref: null },
    agent_id: null,
    installation_id: null,
    installation_epoch: null,
  };
}

function setup(overrides?: {
  envelopeExpiresAt?: unknown;
  hashFn?: (text: string) => unknown;
  grantRef?: unknown;
  grantEpoch?: unknown;
  disclosureRef?: unknown;
  disclosurePolicySha?: unknown;
}) {
  const sender = binding("a"), recipient = binding("b");
  const assignment = { ref: "assignment_1" }, coordinator = { ref: "coordinator_1" };
  const grantRef = overrides && "grantRef" in overrides ? overrides.grantRef : "grant_1";
  const grantEpoch = overrides && "grantEpoch" in overrides ? overrides.grantEpoch : 1;
  const disclosureRef = overrides && "disclosureRef" in overrides ? overrides.disclosureRef : "decision_1";
  const disclosurePolicySha = overrides && "disclosurePolicySha" in overrides ? overrides.disclosurePolicySha : digest(1);
  const envelopeExpiresAt = overrides && "envelopeExpiresAt" in overrides ? overrides.envelopeExpiresAt : 1_000;
  const hash = overrides?.hashFn ?? ((text: string) => digest(text.length));

  const envelope: Record<string, unknown> = {
    grant: { ref: grantRef, epoch: grantEpoch },
    assignment,
    thread_id: "thread_1",
    source: sender.endpoint,
    target: recipient.endpoint,
    actor: sender.actor,
    disclosure: { purpose: "research", decision_ref: disclosureRef, policy_sha256: disclosurePolicySha },
    payload: { kind: "clarify", text: "Which source?" },
    payload_sha256: "",
    expires_at_ms: envelopeExpiresAt,
  };
  const wire = { parseEnvelope: (e: unknown) => e, canonicalJson: (v: unknown) => JSON.stringify(v) };
  envelope.payload_sha256 = hash(wire.canonicalJson(envelope.payload));
  const packet = {
    envelope,
    envelope_sha256: hash(wire.canonicalJson(envelope)),
    delivery_id: digest(2),
    coordinator,
  };
  const grant = {
    ref: grantRef, epoch: grantEpoch, sender, recipient, assignment, thread_id: "thread_1", coordinator,
    purpose: "research", kinds: ["clarify"], state: "active", expires_at_ms: 1_000, funding_mode: "external_self",
  };
  const disclosure = {
    ref: disclosureRef, state: "active", grant_ref: grantRef, grant_epoch: grantEpoch, assignment, recipient,
    purpose: "research", policy_sha256: disclosurePolicySha, payload_sha256: envelope.payload_sha256,
    envelope_sha256: packet.envelope_sha256, expires_at_ms: 1_000,
  };
  const ports = {
    readGrant: () => grant,
    readDisclosure: () => disclosure,
    authenticateService: () => true,
    authorizeRecovery: () => false,
    grantCurrent: () => true,
    disclosureCurrent: () => true,
    specialistCurrent: () => false,
  };
  return { gate: createResearchParticipationAuthority(wire, hash, ports, () => 500), packet };
}

test("createResearchParticipationAuthority rejects missing, NaN, Infinity, and string envelope expires_at_ms", () => {
  expect(setup().gate("dispatch", "service", setup().packet)).toBe(true);
  for (const badExpiry of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, "999999999", 1000.5]) {
    const ctx = setup({ envelopeExpiresAt: badExpiry });
    expect(ctx.gate("dispatch", "service", ctx.packet)).toBe(false);
  }
});

test("createResearchParticipationAuthority rejects non-digest envelope_sha256, payload_sha256, and disclosure policy_sha256", () => {
  for (const badHash of [undefined, "", "not-a-digest"]) {
    const ctx = setup({ hashFn: () => badHash });
    expect(ctx.gate("dispatch", "service", ctx.packet)).toBe(false);
  }
  for (const badPolicyDigest of [undefined, "", "not-a-digest"]) {
    const ctx = setup({ disclosurePolicySha: badPolicyDigest });
    expect(ctx.gate("dispatch", "service", ctx.packet)).toBe(false);
  }
});

test("createResearchParticipationAuthority rejects invalid grant ref/epoch and disclosure decision_ref", () => {
  for (const badRef of [undefined, "", "bad ref with spaces"]) {
    const ctx = setup({ grantRef: badRef });
    expect(ctx.gate("dispatch", "service", ctx.packet)).toBe(false);
    const ctx2 = setup({ disclosureRef: badRef });
    expect(ctx2.gate("dispatch", "service", ctx2.packet)).toBe(false);
  }
  for (const badEpoch of [undefined, 0, -1, 1.5, Number.NaN, "1"]) {
    const ctx = setup({ grantEpoch: badEpoch });
    expect(ctx.gate("dispatch", "service", ctx.packet)).toBe(false);
  }
});
