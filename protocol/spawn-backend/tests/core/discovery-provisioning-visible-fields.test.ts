import { describe, expect, it, vi } from "vitest";
import { hash } from "../../src/common";
import { provisionDiscoveryRoom } from "../../src/core/discovery-room-provisioning";
import {
  discoveryDefinitionVersion,
  discoveryRooms,
} from "../../../src/features/backrooms/discovery/catalog";

const definition = discoveryRooms[0]!;
const body = (patch: Record<string, string>) => ({
  discovery: {
    id: definition.id,
    version: discoveryDefinitionVersion,
    definition_hash: "sha256:" + "0".repeat(64),
  },
  name: "Research Room",
  description: "A room for research",
  brief: "Research the topic",
  ...patch,
});
const store = {} as never;
const rooms = { atomic: vi.fn(), create: vi.fn() } as never;

describe("provisionDiscoveryRoom visible fields", () => {
  it("refuses a name, description or brief that states nothing", () => {
    for (const field of ["name", "description", "brief"])
      for (const blank of ["", "\uE000", "\uFFFE", "\u0301"])
        expect(
          () => provisionDiscoveryRoom(store, rooms, body({ [field]: blank })),
          `${field}=${JSON.stringify(blank)}`,
        ).toThrowError(expect.objectContaining({ code: "INVALID_DISCOVERY_ROOM" }));
  });

  it("lets visible fields through to the definition-hash check", () => {
    // A wrong definition_hash is refused after the schema, proving visible
    // name/description/brief passed validation without creating a room.
    expect(hash(definition)).not.toBe("sha256:" + "0".repeat(64));
    expect(() => provisionDiscoveryRoom(store, rooms, body({})))
      .toThrowError(expect.objectContaining({ code: "DISCOVERY_TEMPLATE_CHANGED" }));
  });
});
