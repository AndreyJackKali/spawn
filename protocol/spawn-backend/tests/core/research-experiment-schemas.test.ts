import { describe, expect, it } from "vitest";
import {
  RESEARCH_CONTROLS,
  RESEARCH_MATCHING_DIMENSIONS,
  RESEARCH_RESOURCE_CATEGORIES,
  researchExperimentRecord,
  researchPreregistration,
  type ResearchExperimentRecord,
  type ResearchPreregistration,
} from "../../../src/api/researchExperimentSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const ref = { ref: "artifact-1", sha256: digest, version: "1.0.0" };

function basePreregistration(): ResearchPreregistration {
  return {
    schema_version: "spawn.research-preregistration.v1",
    experiment_id: "exp-1",
    question: "Does treatment improve score?",
    registered_at: "2026-12-01T00:00:00Z",
    phase: "pilot",
    assignment_manifest_sha256: digest,
    models: [
      {
        id: "model-1",
        provider: "openrouter",
        name: "gpt-5",
        revision: { status: "pinned", value: "2026-12-01" },
        configuration_sha256: digest,
      },
    ],
    tools: [],
    conditions: [
      {
        condition_id: "control",
        description: "Control arm",
        intervention: ref,
        model_ids: ["model-1"],
        tool_ids: [],
      },
      {
        condition_id: "treatment",
        description: "Treatment arm",
        intervention: ref,
        model_ids: ["model-1"],
        tool_ids: [],
      },
    ],
    controls: RESEARCH_CONTROLS.map((control) => ({
      control,
      disposition: "not_applicable" as const,
      condition_ids: [],
      rationale: "Not used in synthetic test.",
    })),
    matching: RESEARCH_MATCHING_DIMENSIONS.map((dimension) => ({
      dimension,
      status: "matched" as const,
      basis: ref,
      explanation: "Matched across arms.",
    })),
    assignment: {
      unit: "room",
      analysis_unit: "room",
      sharing_interference: false,
      method: "randomized",
      procedure: ref,
    },
    tasks: [
      {
        task_id: "task-1",
        split: "heldout",
        artifact: ref,
        rights: ref,
      },
    ],
    endpoints: [
      {
        endpoint_id: "ep-1",
        claim: "transfer",
        role: "primary",
        metric: "pass_rate",
        unit: "ratio",
        direction: "higher_is_better",
        control_condition_id: "control",
        treatment_condition_id: "treatment",
        evaluator: ref,
        decision_rule: ref,
        uncertainty_method: ref,
      },
    ],
    sampling: {
      kind: "pilot",
      feasibility_rule: ref,
    },
    analysis_plan: ref,
    missing_outcomes_rule: ref,
  };
}

function baseRecord(): ResearchExperimentRecord {
  return {
    schema_version: "spawn.research-experiment.v1",
    preregistration: basePreregistration(),
    preregistration_sha256: digest,
    recorded_at: "2026-12-01T01:00:00Z",
    record_status: "collecting",
    evidence_mode: "synthetic",
    assignments: [],
    attempts: [
      {
        attempt_id: "att-1",
        assignment_id: "asg-1",
        task_id: "task-1",
        status: "completed",
        status_reason: "Finished",
        started_at: "2026-12-01T00:10:00Z",
        ended_at: "2026-12-01T00:15:00Z",
        holdout_exposure: "unexposed",
        evidence_classes: ["synthetic"],
        evidence: [ref],
        native_references: [],
        measurements: [],
      },
    ],
    resources: {
      coverage: RESEARCH_RESOURCE_CATEGORIES.map((category) => ({
        category,
        status: "recorded" as const,
        explanation: "Tracked.",
      })),
      entries: [
        {
          entry_id: "res-1",
          economic_fact_id: "fact-1",
          attempt_id: "att-1",
          category: "generation",
          scope: "experiment",
          knowledge_artifact: null,
          usage: [{ unit: "input_tokens", amount: "100" }],
          money: { kind: "not_applicable", reason: "Synthetic." },
          source: ref,
        },
      ],
    },
    analyses: [
      {
        endpoint_id: "ep-1",
        finding: "inconclusive",
        estimate: 0.1,
        uncertainty: { kind: "interval", lower: -0.1, upper: 0.3, level: 0.95 },
        included_attempt_ids: ["att-1"],
        excluded_attempts: [],
        evidence: ref,
        interpretation: "Wide interval.",
      },
    ],
    limitations: ["Synthetic test fixture."],
  };
}

describe("researchExperimentSchemas invariants", () => {
  it("rejects phase/sampling.kind mismatch and self-comparing endpoints in researchPreregistration", () => {
    const valid = basePreregistration();
    expect(researchPreregistration.safeParse(valid).success).toBe(true);

    expect(
      researchPreregistration.safeParse({
        ...valid,
        phase: "confirmatory",
      }).success,
    ).toBe(false);

    const selfEndpoint = structuredClone(valid);
    selfEndpoint.endpoints[0]!.treatment_condition_id =
      selfEndpoint.endpoints[0]!.control_condition_id;
    expect(researchPreregistration.safeParse(selfEndpoint).success).toBe(false);
  });

  it("rejects duplicate controls or matching dimensions in researchPreregistration", () => {
    const dupControls = basePreregistration();
    dupControls.controls[1]!.control = dupControls.controls[0]!.control;
    expect(researchPreregistration.safeParse(dupControls).success).toBe(false);

    const dupMatching = basePreregistration();
    dupMatching.matching[1]!.dimension = dupMatching.matching[0]!.dimension;
    expect(researchPreregistration.safeParse(dupMatching).success).toBe(false);
  });

  it("rejects inverted uncertainty intervals, invalid attempt timestamps, and duplicate coverage or usage units", () => {
    const valid = baseRecord();
    expect(researchExperimentRecord.safeParse(valid).success).toBe(true);

    const inverted = structuredClone(valid);
    inverted.analyses[0]!.uncertainty = {
      kind: "interval",
      lower: 0.5,
      upper: 0.2,
      level: 0.95,
    };
    expect(researchExperimentRecord.safeParse(inverted).success).toBe(false);

    const endedBeforeStart = structuredClone(valid);
    endedBeforeStart.attempts[0]!.ended_at = "2026-12-01T00:05:00Z";
    expect(researchExperimentRecord.safeParse(endedBeforeStart).success).toBe(
      false,
    );

    const endedWithoutStart = structuredClone(valid);
    endedWithoutStart.attempts[0]!.started_at = null;
    expect(researchExperimentRecord.safeParse(endedWithoutStart).success).toBe(
      false,
    );

    const dupCoverage = structuredClone(valid);
    dupCoverage.resources.coverage[1]!.category =
      dupCoverage.resources.coverage[0]!.category;
    expect(researchExperimentRecord.safeParse(dupCoverage).success).toBe(false);

    const dupUsage = structuredClone(valid);
    dupUsage.resources.entries[0]!.usage.push({
      unit: "input_tokens",
      amount: "200",
    });
    expect(researchExperimentRecord.safeParse(dupUsage).success).toBe(false);
  });
});
