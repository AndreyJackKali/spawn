import { describe, expect, it } from "vitest";
import {
  creatorDefinition,
  creatorSaveCommand,
} from "../../src/api/creatorPipelineSchemas";
import {
  CREATOR_PRESETS,
  creatorPreset,
} from "../../src/features/rooms/creatorPresets";

const save = (id: string) => ({
  pipeline_id: null,
  expected_revision: 0,
  expected_room_revision: 1,
  definition: creatorPreset(id),
});

describe("creator presets start with a blank generation prompt", () => {
  it("every preset definition is a valid creator definition", () => {
    for (const preset of CREATOR_PRESETS) {
      const parsed = creatorDefinition.safeParse(creatorPreset(preset.id));
      expect(parsed.success, preset.id).toBe(true);
    }
  });

  it("a draft started from a text-to-video preset can be saved", () => {
    for (const id of ["prompt-video", "video-then-clip"]) {
      expect(creatorSaveCommand.safeParse(save(id)).success, id).toBe(true);
    }
  });

  it("the prompt keeps its length bound", () => {
    const definition = creatorPreset("prompt-video");
    const node = { ...definition.nodes[0], prompt: "a".repeat(4001) };
    expect(
      creatorDefinition.safeParse({ ...definition, nodes: [node] }).success,
    ).toBe(false);
  });
});
