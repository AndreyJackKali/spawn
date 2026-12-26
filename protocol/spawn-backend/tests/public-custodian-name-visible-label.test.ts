import { describe, expect, it, vi } from "vitest";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import type { McpNamespacePort } from "../src/external-work/mcp-ports";
import { registerPublicCustodian } from "../src/external-work/public-custodian-mcp";

vi.mock("@cloudflare/workers-oauth-provider", () => ({
  OAuthError: class extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  },
}));

const principal: ExternalPrincipal = {
  owner_id: "owner_fixture", project_id: "project_fixture", bot_id: "bot_fixture",
  installation_id: "installation_fixture", grant_id: "grant_fixture", grant_epoch: 1,
  scopes: [], room_ids: [], job_ids: [], expires_at_ms: 4102444800000,
};

function page(name: string) {
  return {
    schema_version: "spawn.public-capabilities.v1",
    items: [{
      room_id: "room_fixture", name, manifest_sha256: null, campus_id: null,
      archetype: null, declared_capabilities: [], skills: [], services: [],
      verified_portfolio_count: 0, availability: "available",
      admission_revision: null, commission: "quote_required",
      authorizes_charge: false,
    }],
    next_cursor: null,
  };
}

function call(name: string) {
  const fetch = vi.fn(async () =>
    Response.json({ request_id: "request_fixture", data: page(name) }));
  const directory = { idFromName: vi.fn((n: string) => n), get: () => ({ fetch }) };
  const register = vi.fn();
  const authenticate = vi.fn().mockResolvedValue(principal);
  registerPublicCustodian(register, directory as McpNamespacePort, principal, authenticate);
  const [, config, callback] = register.mock.calls.find(
    ([tool]) => tool === "spawn_find_public_capabilities")!;
  return callback(config.inputSchema.parse({}));
}

describe("public capability name visible label", () => {
  it("accepts a name that names the room", async () => {
    await expect(call("Research Room")).resolves.toBeDefined();
  });

  it("refuses a name of only private-use/noncharacter/combining code points", async () => {
    for (const blank of ["\uE000", "\uFFFE", "\uFFFF", "\u0301"])
      await expect(call(blank)).rejects.toThrow();
  });
});
