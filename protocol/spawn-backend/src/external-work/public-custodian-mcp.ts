import { OAuthError } from "@cloudflare/workers-oauth-provider";
import { z } from "zod";
import { assert, hasVisibleLabel, hash } from "../common";
import { capabilityQuerySchema } from "../core/capability-directory";
import { backroomManifestSchema } from "../core/platform-room-seed-manifest";
import { portfolioLimit } from "../core/portfolio-ledger";
import { custodianQuestionSchema, custodianRoomId, custodianView } from "../core/room-custodian";
import { publicBackroomRpc } from "../public-backroom-reader";
import type { ExternalPrincipal } from "./contracts";
import type { createExternalMcpToolRegistry } from "./mcp-auth";
import type { McpNamespacePort } from "./mcp-ports";

type Register = ReturnType<typeof createExternalMcpToolRegistry>["registerTool"];

export const publicCustodianInput = z.strictObject({
  room_id: custodianRoomId,
  inquiry: custodianQuestionSchema.optional(),
});

const manifest = backroomManifestSchema.shape;
const publicCapabilityPage = z.strictObject({
  schema_version: z.literal("spawn.public-capabilities.v1"),
  items: z.array(z.strictObject({
    room_id: custodianRoomId,
    // capabilityItem publishes a name of at most 100 characters; 200
    // UTF-16 units is that cap only when every character is astral.
    name: z.string().min(1).max(200)
      .refine((name) => Array.from(name).length <= 100)
      .refine(hasVisibleLabel),
    manifest_sha256: manifest.manifest_sha256.nullable(),
    campus_id: manifest.campus_id.nullable(),
    archetype: manifest.archetype.nullable(),
    declared_capabilities: z.array(manifest.declared_capabilities.element),
    skills: z.array(manifest.skills.element.pick({ skill_id: true, version: true, service_id: true })),
    services: z.array(manifest.services.element.pick({
      service_id: true, title: true, base_price_micro_usd: true, currency: true,
    }).extend({ terms: z.literal("planning_defaults") })),
    // capabilityItem counts entries of a Custodian snapshot, which holds at
    // most portfolioLimit entries (room-custodian snapshotSchema).
    verified_portfolio_count: z.int().nonnegative().max(portfolioLimit),
    availability: z.enum(["available", "unavailable"]),
    admission_revision: z.int().positive().nullable(),
    commission: z.enum(["quote_required", "unavailable"]),
    authorizes_charge: z.literal(false),
  }).superRefine((item, context) => {
    if ((item.availability === "available") !== (item.admission_revision !== null))
      context.addIssue({
        code: "custom",
        path: ["admission_revision"],
        message: "Available rooms name an admission revision; unavailable rooms name none",
      });
    if (
      item.commission === "quote_required" &&
      (item.manifest_sha256 === null ||
        item.campus_id === null ||
        item.archetype === null ||
        item.declared_capabilities.length === 0 ||
        item.skills.length === 0 ||
        item.services.length === 0)
    )
      context.addIssue({
        code: "custom",
        path: ["commission"],
        message: "A quote-required room names the manifest, capabilities, skills and services behind the quote",
      });
  }).superRefine((item, context) => {
    // One room listing the same capability, skill or service twice is one
    // entry repeated, not two: the manifest schema already refuses duplicate
    // declared capabilities, skill ids and service ids, so a directory page
    // carrying them is not a projection of any valid manifest.
    if (
      new Set(item.declared_capabilities).size !== item.declared_capabilities.length ||
      new Set(item.skills.map((skill) => skill.skill_id)).size !== item.skills.length ||
      new Set(item.services.map((service) => service.service_id)).size !== item.services.length
    )
      context.addIssue({
        code: "custom",
        message: "Duplicate capability, skill or service in public capability item",
      });
  })).max(20),
  next_cursor: z.string().nullable(),
});

/** Only the published directory can resolve this selector. No owner or Workspace fallback. */
export function registerPublicCustodian(
  register: Register,
  directory: McpNamespacePort,
  principal: ExternalPrincipal,
  authenticate: () => Promise<ExternalPrincipal>,
) {
  if (principal.engineering_assignment_only) return;
  const binding = hash(principal);
  const recheck = async () => {
    const current = await authenticate();
    if (current.expires_at_ms <= Date.now() || hash(current) !== binding)
      throw new OAuthError("invalid_token", { description: "SPAWN installation authority changed" });
  };
  register(
    "spawn_read_public_custodian",
    {
      description:
        "Read a public Backroom's published services, skills and verified portfolio by canonical room ID. An optional inquiry selects a factual answer or non-binding planning estimate. Does not read private rooms, send a message, submit work, approve spending or create a quote.",
      inputSchema: publicCustodianInput,
      annotations: {
        title: "Read public Backroom Custodian",
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      },
    },
    async ({ room_id, inquiry }) => {
      await recheck();
      const source = await publicBackroomRpc(directory, "directory", "room_custodian", { id: room_id });
      await recheck();
      const data = custodianView(room_id, source, inquiry);
      return {
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: { data },
      };
    },
  );
  register(
    "spawn_find_public_capabilities",
    {
      description:
        "Find published Backrooms by campus, capability, skill, service, availability or verified portfolio count. Pass next_cursor as cursor even after an empty page; null ends the scan. Prices are planning defaults only. Read a listed Custodian by room_id; this search cannot request work or authorize a charge.",
      inputSchema: capabilityQuerySchema,
      annotations: {
        title: "Find public Backroom capabilities",
        readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
      },
    },
    async (query) => {
      await recheck();
      const source = await publicBackroomRpc(directory, "directory", "capabilities", query);
      await recheck();
      const data = publicCapabilityPage.parse(source);
      assert(
        data.items.length <= query.limit &&
        new Set(data.items.map((item) => item.room_id)).size === data.items.length &&
        (data.next_cursor === null || data.next_cursor === String(query.cursor + query.limit)),
        "INVALID_CAPABILITY_DIRECTORY", 503,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: { data },
      };
    },
  );
}
