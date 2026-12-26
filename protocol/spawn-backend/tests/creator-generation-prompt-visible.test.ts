import { describe, expect, it } from "vitest";
import { creatorReview } from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;

// A definition prompt may be blank (the video presets start blank), so the
// gate against a blank generation prompt is the review request: the prompt
// the reviewer approves and the model receives.
const review = (definitionPrompt: string, requestPrompt: string) => ({
  review_id: "rev_1",
  review_hash: digest,
  pipeline_id: "pipe_1",
  room_id: "room_1",
  draft_revision: 1,
  definition_hash: digest,
  room_revision: 1,
  capability_hash: digest,
  authority_hash: digest,
  expires_at: 1_700_000_000_000,
  definition: {
    version: 1 as const,
    name: "Creator flow",
    preset_id: null,
    sources: [],
    nodes: [
      {
        node_id: "gen_1",
        kind: "generate_video" as const,
        prompt: definitionPrompt,
        recipe_id: null,
        role_id: null,
        reference_artifact_id: null,
      },
    ],
  },
  total_micro_usd: "1000",
  generations: [
    {
      node_id: "gen_1",
      role_id: "role_1",
      request: {
        kind: "video" as const,
        prompt: requestPrompt,
        model: "vendor/video-model",
        duration: 5,
        resolution: "720p" as const,
        aspect_ratio: "16:9" as const,
        generate_audio: false,
      },
      upper_bound_micro_usd: "1000",
      input_artifact_ids: [],
    },
  ],
});

const BLANK_PROMPTS = ["", "   ", "\u200b", "\u2800", "\u0000\u0007", "\uFFF9", "\u{13430}"];

describe("creatorReview generation request prompt", () => {
  it("accepts a visible request prompt, also for a blank definition prompt", () => {
    expect(creatorReview.safeParse(review("A scenic sunrise", "A scenic sunrise")).success).toBe(true);
    expect(creatorReview.safeParse(review("", "A scenic sunrise")).success).toBe(true);
  });

  it("rejects a blank or blank-rendering request prompt", () => {
    for (const prompt of BLANK_PROMPTS) {
      const parsed = creatorReview.safeParse(review("", prompt));
      expect(parsed.success, JSON.stringify(prompt)).toBe(false);
      if (!parsed.success)
        expect(
          parsed.error.issues.some(
            (issue) => issue.path.join(".") === "generations.0.request.prompt",
          ),
          JSON.stringify(prompt),
        ).toBe(true);
    }
  });
});
