import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const digest = `sha256:${"a".repeat(64)}`;
const otherDigest = `sha256:${"b".repeat(64)}`;

function workspace(steps: unknown[]) {
  return {
    templateId: "template-1",
    definitionVersion: 1 as const,
    definitionHash: digest,
    method: "Compare readings",
    requestedCapabilities: ["room.context"],
    capability: "Measured parts",
    requiredTools: "None",
    output: "A checked reading",
    acceptance: "Two readings agree",
    exchanges: [],
    agentRoles: [
      {
        id: "reader",
        name: "Reader",
        instruction: "Read the notice",
        kind: "human" as const,
        agentId: null,
        agentVersion: null,
      },
    ],
    steps,
  };
}

function step(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    roleId: "reader",
    action: `Do ${id}`,
    inputStepIds: [],
    taskIds: [],
    accepted: null,
    ...overrides,
  };
}

const checkpoint = {
  artifactId: "artifact-1",
  artifactRevision: 1,
  contentHash: digest,
  title: "Reading",
  acceptedAt: "2026-12-15T00:00:00Z",
};

describe("discoveryWorkspace task and artifact pin identity", () => {
  it("accepts distinct tasks and distinct artifact pins", () => {
    const parsed = discoveryWorkspace.safeParse(
      workspace([
        step("step-01", { taskIds: ["task-1"], accepted: checkpoint }),
        step("step-02", {
          inputStepIds: ["step-01"],
          taskIds: ["task-2"],
          attemptInputs: [
            {
              taskId: "task-2",
              inputs: [
                { artifactId: "artifact-1", artifactRevision: 1, contentHash: digest },
                { artifactId: "artifact-2", artifactRevision: 3, contentHash: otherDigest },
              ],
            },
          ],
        }),
      ]),
    );
    expect(parsed.success).toBe(true);
  });

  it("refuses the same task listed twice in one step", () => {
    const parsed = discoveryWorkspace.safeParse(
      workspace([step("step-01", { taskIds: ["task-1", "task-1"] })]),
    );
    expect(parsed.success).toBe(false);
  });

  it("refuses the same task claimed by two steps", () => {
    const parsed = discoveryWorkspace.safeParse(
      workspace([
        step("step-01", { taskIds: ["task-1"], accepted: checkpoint }),
        step("step-02", { inputStepIds: ["step-01"], taskIds: ["task-1"] }),
      ]),
    );
    expect(parsed.success).toBe(false);
  });

  it("refuses one attempt pinning the same artifact at two revisions", () => {
    const parsed = discoveryWorkspace.safeParse(
      workspace([
        step("step-01", {
          taskIds: ["task-1"],
          attemptInputs: [
            {
              taskId: "task-1",
              inputs: [
                { artifactId: "artifact-1", artifactRevision: 1, contentHash: digest },
                { artifactId: "artifact-1", artifactRevision: 2, contentHash: otherDigest },
              ],
            },
          ],
        }),
      ]),
    );
    expect(parsed.success).toBe(false);
  });
});
