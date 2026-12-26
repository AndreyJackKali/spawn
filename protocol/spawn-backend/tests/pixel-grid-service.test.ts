import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { validatePixelGridService } from "../src/core/pixel-grid-service";
import { pixelGridResultContract } from "../src/external-work/pixel-grid-contract";

function service(available: boolean, blockers: string[]) {
  const body = {
    schema_version: "spawn.platform-pixel-grid-service.v1" as const,
    service_id: "index-09-pixel-grid-v1" as const,
    source_service_id: "index-09" as const,
    source_service_hash: hash("source"),
    source_room_id: "room_index",
    source_room_revision: 1,
    source_agent_version: 1,
    model_route_hash: hash("route"),
    production_instructions_hash: hash("instructions"),
    result_contract: "pixel_grid_v1" as const,
    result_contract_hash: hash(pixelGridResultContract),
    maximum_serialized_bytes: 65536 as const,
    output_kind: "text" as const,
    requires_external_parent: true as const,
  };
  return { ...body, service_hash: hash(body), available, blockers };
}

describe("pixel-grid service status", () => {
  it("accepts available without blockers and unavailable with a blocker", () => {
    expect(validatePixelGridService(service(true, [])).available).toBe(true);
    expect(validatePixelGridService(service(false, ["provider_down"])).available)
      .toBe(false);
  });

  it("refuses an available service that still names a blocker", () => {
    expect(() => validatePixelGridService(service(true, ["provider_down"])))
      .toThrow("PIXEL_GRID_SERVICE_CHANGED");
  });
});
