import { z } from "zod";
import { hasVisibleText } from "./visibleText";

// An identity made only of private-use/noncharacter (or other blank-rendering)
// code points passes min(1) yet names, instructs and titles nothing.
const identity = z.string().min(1).refine(hasVisibleText);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const resident = z
  .object({
    id: identity,
    name: identity,
    instruction: identity,
    kind: z.enum(["agent", "human"]),
    agentId: identity.nullable(),
    agentVersion: z.number().int().positive().nullable(),
  })
  .strict()
  .refine((role) =>
    role.kind === "agent"
      ? !!role.agentId && role.agentVersion !== null
      : role.agentId === null && role.agentVersion === null,
  );
const acceptedAt = z.iso
  .datetime({ offset: true })
  .refine((value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
    if (!match || !Number.isFinite(Date.parse(value))) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    );
  });
const checkpoint = z
  .object({
    artifactId: identity,
    artifactRevision: z.number().int().positive(),
    contentHash: digest,
    title: identity,
    acceptedAt,
  })
  .strict();
const step = z
  .object({
    id: identity,
    roleId: identity,
    action: identity,
    manualEvidence: z.enum(["record", "image", "video"]).optional(),
    inputStepIds: z.array(identity),
    taskIds: z.array(identity),
    attemptInputs: z.array(z.object({
      taskId: identity,
      inputs: z.array(z.object({ artifactId: identity, artifactRevision: z.number().int().positive(), contentHash: digest }).strict()),
    }).strict()).optional(),
    accepted: checkpoint.nullable(),
  })
  .strict();
export const discoveryWorkspace = z
  .object({
    templateId: identity,
    definitionVersion: z.literal(1),
    definitionHash: digest,
    method: identity,
    requestedCapabilities: z.array(identity).refine((caps) => new Set(caps).size === caps.length),
    capability: identity,
    requiredTools: z.string(),
    output: identity,
    acceptance: identity,
    exchanges: z.array(
      z.object({ target: identity, description: identity }).strict(),
    ),
    agentRoles: z.array(resident),
    steps: z.array(step).min(1),
  })
  .strict()
  .refine(
    (plan) => {
      // A capability, exchange target, step input or task listed twice is
      // one entry, not two: duplicates would double-count the request, the
      // peer edge, the dependency and the work the step claims to run.
      if (
        new Set(plan.requestedCapabilities).size !==
          plan.requestedCapabilities.length ||
        new Set(plan.exchanges.map((exchange) => exchange.target)).size !==
          plan.exchanges.length
      )
        return false;
      const roles = new Set(plan.agentRoles.map((role) => role.id));
      const prior = new Set<string>();
      // A task belongs to one step: listing it twice, or claiming it
      // from a second step, leaves which step its attempt inputs and
      // evidence belong to ambiguous. Likewise one attempt pins each
      // input artifact once; the same artifact at two revisions or
      // hashes names two different inputs under one identity.
      const seenTaskIds = new Set<string>();
      let unfinished = false;
      for (const step of plan.steps) {
        if (
          prior.has(step.id) ||
          new Set(step.inputStepIds).size !== step.inputStepIds.length ||
          new Set(step.taskIds).size !== step.taskIds.length ||
          !roles.has(step.roleId) ||
          step.inputStepIds.some((id) => !prior.has(id)) ||
          step.taskIds.some((taskId) => seenTaskIds.has(taskId)) ||
          (step.attemptInputs && (step.attemptInputs.some((attempt) => !step.taskIds.includes(attempt.taskId) || new Set(attempt.inputs.map((input) => input.artifactId)).size !== attempt.inputs.length) || new Set(step.attemptInputs.map((attempt) => attempt.taskId)).size !== step.attemptInputs.length)) ||
          (unfinished && (step.accepted || step.taskIds.length > 0))
        )
          return false;
        for (const taskId of step.taskIds) seenTaskIds.add(taskId);
        prior.add(step.id);
        if (!step.accepted) unfinished = true;
      }
      const exchangeTargets = new Set(
        plan.exchanges.map((exchange) => exchange.target),
      );
      return (
        roles.size === plan.agentRoles.length &&
        exchangeTargets.size === plan.exchanges.length
      );
    },
    { message: "Invalid discovery workflow or dependencies" },
  );
export type DiscoveryWorkspace = z.infer<typeof discoveryWorkspace>;
export type DiscoveryStep = DiscoveryWorkspace["steps"][number];
export type DiscoveryRoomCreate = {
  discovery: { id: string; version: 1; definition_hash: string };
  name: string;
  description: string;
  brief: string;
};

/** Historical receipts are immutable; current validity follows exact evidence and dependencies. */
export function discoveryEvidenceValidity(
  plan: DiscoveryWorkspace,
  artifacts: readonly { artifact_id: string; status: string; revision: number; content_hash: string }[],
): Map<string, "pending" | "valid" | "invalid"> {
  const validity = new Map<string, "pending" | "valid" | "invalid">();
  for (const step of plan.steps) {
    const receipt = step.accepted;
    if (!receipt) {
      validity.set(step.id, "pending");
      continue;
    }
    // The list may carry several revisions of one artifact; the receipt is
    // valid when any of them is the accepted evidence it names, whatever
    // order the revisions arrive in.
    const evidence = artifacts.find((artifact) => artifact.artifact_id === receipt.artifactId &&
      artifact.status === "accepted" && artifact.revision >= receipt.artifactRevision &&
      artifact.content_hash === receipt.contentHash);
    validity.set(step.id, evidence &&
      step.inputStepIds.every((id) => validity.get(id) === "valid") ? "valid" : "invalid");
  }
  return validity;
}
