import { describe, expect, it } from "vitest";
import {
  buildCreationPlan,
  creationDraftDigest,
  exportCreationDraft,
  importCreationDraft,
  parseCreationDraft,
} from "../../src/features/creation/creationPlan";

const agentDraft = (name: string, system_instructions: string) => ({
  schema_version: "spawn.creation-draft.v1",
  draft_id: "draft-1",
  revision: 1,
  agents: [
    {
      key: "helper",
      input: {
        name,
        model_route_id: "route-1",
        system_instructions,
        backstory: "",
        visibility: "private",
      },
    },
  ],
  rooms: [],
  lineage: [],
});

const roomDraft = (
  name: string,
  token_identity?: { name: string; symbol: string },
) => ({
  schema_version: "spawn.creation-draft.v1",
  draft_id: "draft-1",
  revision: 1,
  agents: [],
  rooms: [
    {
      key: "lab",
      input: {
        kind: token_identity ? "trading" : "research",
        name,
        description: "",
        visibility: "private",
        brief: "",
        ...(token_identity ? { token_identity } : {}),
      },
      roles: [],
    },
  ],
  lineage: [],
});

describe("fresh creation admission requires visible names and instructions", () => {
  it("rejects blank-rendering agent names and instructions for fresh creation", () => {
    for (const draft of [
      agentDraft("\u200b", "Answer carefully."),
      agentDraft("Helper", "\u2800"),
      agentDraft("\u0301", "Answer carefully."),
    ]) {
      const retained = parseCreationDraft(draft);
      const digest = creationDraftDigest(retained);
      expect(importCreationDraft(exportCreationDraft(retained))).toEqual(retained);
      expect(creationDraftDigest(retained)).toBe(digest);
      expect(() => buildCreationPlan(retained, "owner-project")).toThrow(
        "INVALID_CREATION_DRAFT",
      );
    }
  });

  it("rejects blank-rendering room and token names for fresh creation", () => {
    for (const draft of [
      roomDraft("\u200b"),
      roomDraft("Lab", { name: "\u200b", symbol: "LAB" }),
      roomDraft("Lab", { name: "Lab token", symbol: "\u2800" }),
    ]) {
      const retained = parseCreationDraft(draft);
      expect(() => buildCreationPlan(retained, "owner-project")).toThrow(
        "INVALID_CREATION_DRAFT",
      );
    }
  });

  it("permits visible shaping in names and instructions", () => {
    const agent = buildCreationPlan(
      agentDraft("Cafe\u0301 helper", "Use \u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 shaping."),
      "owner-project",
    );
    expect(agent.steps).toHaveLength(1);
    const room = buildCreationPlan(roomDraft("Lab"), "owner-project");
    expect(room.steps).toHaveLength(1);
  });
});
