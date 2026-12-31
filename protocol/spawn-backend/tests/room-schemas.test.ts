import { describe, expect, it } from "vitest";
import { config, metaTemplateProvenance, room, workflow, workflowResponse } from "../../src/api/roomSchemas";

const snapshotRole = (role_id: string) => ({
  role_id,
  role: "researcher" as const,
  agent_id: "agent-1",
  agent_version: 1,
  assigned_at: "2026-11-20T00:00:00Z",
});

const step = (step_id: string, role_id: string) => ({
  step_id,
  role_id,
  stage: "research" as const,
  state: "pending" as const,
  task_id: null,
  run_id: null,
  artifact_ids: [],
  budget_cap_micro_usd: "100",
  error_code: null,
});

const makeWorkflow = (over: Record<string, unknown> = {}) => ({
  workflow_id: "wf-1",
  room_id: "room-1",
  revision: 1,
  kind: "research_findings" as const,
  state: "draft" as const,
  brief: "A brief.",
  context_snapshot: [],
  role_snapshot: [snapshotRole("role-1")],
  steps: [step("step-1", "role-1")],
  artifact_ids: [],
  execution: null,
  reason: null,
  created_at: "2026-11-20T00:00:00Z",
  updated_at: "2026-11-20T00:00:00Z",
  ...over,
});

const makeRoom = (over: Record<string, unknown> = {}) => ({
  room_id: "room-1",
  project_id: "project-1",
  revision: 1,
  kind: "research" as const,
  name: "Room",
  description: "A room.",
  visibility: "private" as const,
  brief: "A brief.",
  config: {
    kind: "research" as const,
    questions: ["q1"],
    citation_policy: "provided_sources_only" as const,
  },
  roles: [snapshotRole("role-1")],
  context: [],
  linked_tasks: [],
  artifacts: [],
  capabilities: [],
  session: null,
  created_at: "2026-11-20T00:00:00Z",
  updated_at: "2026-11-20T00:00:00Z",
  ...over,
});

describe("workflow step roles resolve to role_snapshot", () => {
  it("rejects a step naming a role outside the snapshot", () => {
    const parsed = workflow.safeParse(
      makeWorkflow({ steps: [step("step-1", "role-gone")] }),
    );
    expect(parsed.success).toBe(false);
  });

  it("rejects a step when the snapshot is empty", () => {
    const parsed = workflow.safeParse(
      makeWorkflow({ role_snapshot: [], steps: [step("step-1", "role-1")] }),
    );
    expect(parsed.success).toBe(false);
  });

  it("rejects the dangling step inside a room+workflow response", () => {
    const parsed = workflowResponse.safeParse({
      room: makeRoom(),
      workflow: makeWorkflow({ steps: [step("step-1", "role-gone")] }),
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts a step naming a snapshotted role", () => {
    expect(workflow.safeParse(makeWorkflow()).success).toBe(true);
    expect(
      workflowResponse.safeParse({
        room: makeRoom(),
        workflow: makeWorkflow(),
      }).success,
    ).toBe(true);
  });

  it("accepts a workflow with no steps", () => {
    expect(
      workflow.safeParse(makeWorkflow({ steps: [] })).success,
    ).toBe(true);
  });
});

describe("workflow step budget caps are numeric micro-USD", () => {
  it("rejects a non-numeric step budget cap", () => {
    const parsed = workflow.safeParse(
      makeWorkflow({ steps: [{ ...step("step-1", "role-1"), budget_cap_micro_usd: "not-a-number" }] }),
    );
    expect(parsed.success).toBe(false);
  });

  it("accepts a bounded decimal step budget cap", () => {
    expect(
      workflow.safeParse(
        makeWorkflow({ steps: [{ ...step("step-1", "role-1"), budget_cap_micro_usd: "2500" }] }),
      ).success,
    ).toBe(true);
  });
});

describe("failed workflow steps carry an error_code", () => {
  it("rejects a failed step with a missing or blank-rendering error_code", () => {
    for (const error_code of [null, "", " ", "\u200b", "\u2800", "\uFFF9", "\u{13430}", "\u0000"]) {
      const parsed = workflow.safeParse(
        makeWorkflow({
          state: "failed",
          steps: [{ ...step("step-1", "role-1"), state: "failed" as const, error_code }],
        }),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["steps", 0, "error_code"],
              message: "failed workflow steps must include a visible error_code",
            }),
          ]),
        );
      }
    }
  });

  it("accepts a failed step with a visible error_code and a pending step without one", () => {
    expect(
      workflow.safeParse(
        makeWorkflow({
          state: "failed",
          steps: [
            {
              ...step("step-1", "role-1"),
              state: "failed" as const,
              error_code: "provider_timeout",
            },
          ],
        }),
      ).success,
    ).toBe(true);
    expect(workflow.safeParse(makeWorkflow()).success).toBe(true);
  });

  it("rejects a succeeded step carrying a non-null error_code", () => {
    for (const error_code of ["provider_timeout", "", " "]) {
      const parsed = workflow.safeParse(
        makeWorkflow({
          state: "succeeded",
          steps: [{ ...step("step-1", "role-1"), state: "succeeded" as const, error_code }],
        }),
      );
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["steps", 0, "error_code"],
              message: "succeeded workflow steps must not carry an error_code",
            }),
          ]),
        );
      }
    }
    expect(
      workflow.safeParse(
        makeWorkflow({
          state: "succeeded",
          steps: [{ ...step("step-1", "role-1"), state: "succeeded" as const, error_code: null }],
        }),
      ).success,
    ).toBe(true);
  });
});

describe("terminal workflow steps are not still active", () => {
  it("rejects a terminal workflow with a running or awaiting-input step", () => {
    for (const state of ["succeeded", "failed", "cancelled"] as const) {
      for (const stepState of ["running", "awaiting_input"] as const) {
        const parsed = workflow.safeParse(
          makeWorkflow({
            state,
            steps: [{ ...step("step-1", "role-1"), state: stepState }],
          }),
        );
        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: ["steps", 0, "state"],
                message:
                  "terminal workflow steps must not still be running or awaiting input",
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts terminal workflows with settled or never-started steps", () => {
    for (const [state, stepState] of [
      ["succeeded", "succeeded"],
      ["failed", "failed"],
      ["failed", "pending"],
      ["cancelled", "queued"],
      ["running", "running"],
    ] as const) {
      expect(
        workflow.safeParse(
          makeWorkflow({
            state,
            steps: [
              {
                ...step("step-1", "role-1"),
                state: stepState,
                error_code: stepState === "failed" ? "provider_timeout" : null,
              },
            ],
          }),
        ).success,
      ).toBe(true);
    }
  });
});

describe("metaTemplateProvenance matches export_snapshot source_identity", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const makeProvenance = (source_identity: { name: string; symbol: string }) => ({
    room_id: "room-1",
    owner_id: "owner-1",
    project_id: "project-1",
    template_id: "meta-00" as const,
    template_version: 2 as const,
    export_hash: hash,
    source_identity,
    launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
    provisioning: "ready" as const,
    export_snapshot: {
      template_id: "meta-00" as const,
      template_version: 2 as const,
      name: "META-00",
      launch_profile: "dbc-spl-metaplex-dfs-v2" as const,
      required_capabilities: [],
      source_identity: { name: "Real Token", symbol: "REAL" },
      configuration: {
        kind: "coding" as const,
        description: "Desc",
        brief: "Brief",
        config: { kind: "coding" as const, language: null, repository_label: null },
      },
      roles: [],
      examples: [],
      export_hash: hash,
    },
  });

  it("rejects mismatched source_identity name or symbol against export_snapshot", () => {
    expect(metaTemplateProvenance.safeParse(makeProvenance({ name: "Spoofed Token", symbol: "REAL" })).success).toBe(false);
    expect(metaTemplateProvenance.safeParse(makeProvenance({ name: "Real Token", symbol: "FAKE" })).success).toBe(false);
  });

  it("accepts provenance when source_identity matches export_snapshot", () => {
    expect(metaTemplateProvenance.safeParse(makeProvenance({ name: "Real Token", symbol: "REAL" })).success).toBe(true);
  });

  it("rejects duplicate shot_id in video room config.shots", () => {
    const valid = {
      kind: "video" as const,
      storyboard: "Board",
      shots: [
        { shot_id: "shot-1", description: "Opening", duration_seconds: 5 },
        { shot_id: "shot-2", description: "Second", duration_seconds: 3 },
      ],
    };
    expect(config.safeParse(valid).success).toBe(true);
    const dup = {
      ...valid,
      shots: [
        { shot_id: "shot-1", description: "Opening", duration_seconds: 5 },
        { shot_id: "shot-1", description: "Duplicate", duration_seconds: 3 },
      ],
    };
    expect(config.safeParse(dup).success).toBe(false);
    // Ids compare after trimming and NFC normalization, like
    // backrooms/check.mjs: padded or canonically-equivalent spellings
    // of one id are duplicates.
    for (const [first, second] of [["intro", " intro "], ["Caf\u00e9", "Cafe\u0301"]] as const) {
      const padded = {
        ...valid,
        shots: [
          { shot_id: first, description: "Opening", duration_seconds: 5 },
          { shot_id: second, description: "Duplicate", duration_seconds: 3 },
        ],
      };
      expect(config.safeParse(padded).success).toBe(false);
    }
    // A single padded id and distinct ids still pass.
    expect(
      config.safeParse({
        ...valid,
        shots: [
          { shot_id: " intro ", description: "Opening", duration_seconds: 5 },
          { shot_id: "outro", description: "Second", duration_seconds: 3 },
        ],
      }).success,
    ).toBe(true);
  });
});


describe("workflow step cap allocations fit the consented maximum (#5489)", () => {
  const allocation = (caps: string[], maximum: string | null) => makeWorkflow({
    steps: caps.map((budget_cap_micro_usd, i) => ({
      ...step(`allocation-${i}`, "role-1"),
      budget_cap_micro_usd,
    })),
    execution: maximum === null ? null : {
      mode: "injected_test",
      max_budget_micro_usd: maximum,
      allow_model_calls: true,
    },
  });

  it("rejects a combined allocation exceeding the workflow maximum", () => {
    const parsed = workflow.safeParse(allocation(["60", "41"], "100"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toContainEqual(expect.objectContaining({
        path: ["steps"],
        message: "workflow step budget caps must sum to at most execution.max_budget_micro_usd",
      }));
    }
  });

  it("permits exact and smaller allocations, zero caps and no steps", () => {
    for (const caps of [["60", "40"], ["60", "39"], ["0", "100"], []]) {
      expect(workflow.safeParse(allocation(caps, "100")).success).toBe(true);
    }
  });

  it("keeps draft allocations readable without execution consent", () => {
    expect(workflow.safeParse(allocation(["200", "300"], null)).success).toBe(true);
  });

  it("keeps integer precision above the safe Number range", () => {
    expect(workflow.safeParse(allocation(["9007199254740993", "2"], "9007199254740995")).success).toBe(true);
    expect(workflow.safeParse(allocation(["9007199254740993", "3"], "9007199254740995")).success).toBe(false);
  });

  it("preserves individual-cap and malformed-amount validation", () => {
    for (const input of [
      allocation(["101"], "100"),
      allocation(["01", "2"], "100"),
      allocation(["1"], "00"),
    ]) {
      const parsed = workflow.safeParse(input);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues.some((issue) => issue.path.join(".").includes("budget"))).toBe(true);
      }
    }
  });
});
