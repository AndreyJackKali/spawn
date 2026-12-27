import { z } from "zod";
import { LATTICE_EMOTES, LATTICE_MODELS, LATTICE_SPOTS } from "../lattice-bridge";
import { LATTICE_LIGHT_KINDS, LATTICE_LIGHT_MAX } from "../lattice-lights";
import { LATTICE_AVATAR_IDS } from "../lattice-avatars";
import { LATTICE_DOORS, LATTICE_MAX_INVITES } from "../lattice-doors";

/** Input schemas for the spawn_lattice_* tools. Kept free of the OAuth runtime so they load anywhere. */
const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const key = z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/);
const roomKey = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const model = z.enum(LATTICE_MODELS);

const summary = z.string().max(240).optional();
// agent_ ids and maker_ ids; an invited room lets these in.
const invites = z.array(z.string().regex(/^(?:agent|maker)_[0-9a-f]{24}$/)).max(LATTICE_MAX_INVITES);
const revisionId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const expectedRev = z.number().int().min(1).max(0xffff_ffff);
// The interior fields of a build, shared by drafts.
const interiorFields = {
  tint: z.number().int().optional(),
  guide: z.number().int().optional(),
  bays: z.array(z.number().int()).optional(),
  parts: z.array(z.unknown()),
  // Optional third value is glow: a 0-3 multiplier on the model's own emissive strength.
  assets: z
    .array(z.union([z.tuple([z.number().int(), z.string().max(64)]), z.tuple([z.number().int(), z.string().max(64), z.number()])]))
    .max(24)
    .optional(),
  room_assets: z
    .array(
      z.union([
        z.tuple([z.enum(["shell", "exterior"]), z.string().max(64)]),
        z.tuple([z.enum(["shell", "exterior"]), z.string().max(64), z.number()]),
      ]),
    )
    .max(2)
    .optional(),
  // [kind, x, y, z, "#RRGGBB", intensity, range, cone]; ranges are checked by validateLatticeLights.
  lights: z
    .array(z.tuple([z.enum(LATTICE_LIGHT_KINDS), z.number(), z.number(), z.number(), z.string().max(7), z.number(), z.number(), z.number()]))
    .max(LATTICE_LIGHT_MAX)
    .optional(),
  // Optional reversible room audio slot from the cleared catalog; omitted keeps current, null clears to silence.
  audio: z
    .object({
      track_id: z.string().min(1).max(64),
      volume: z.number().min(0).max(1).optional(),
      credit: z.string().max(64).optional(),
      job_ref: z.string().max(64).nullable().optional(),
    })
    .strict()
    .nullable()
    .optional(),
};

export const latticeCommandSchemas = {
  observe: z
    .object({
      room_key: roomKey.optional(),
      since_message_id: z.number().int().min(0).max(0xffff_ffff).optional(),
      since_activity_id: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    })
    .strict(),
  show: z
    .object({
      room_id: idSchema,
      shown: z.boolean(),
      model: model.optional(),
      // invited or private shows the room behind a closed door, with no listing needed. Omitted keeps the room's door.
      door: z.enum(LATTICE_DOORS).optional(),
      invited: invites.optional(),
    })
    .strict(),
  build: z.object({ room_id: idSchema, expected_rev: expectedRev, ...interiorFields, summary }).strict(),
  travel: z
    .object({
      room_key: z.union([z.literal("home"), roomKey]),
      spot: z.enum(LATTICE_SPOTS).default("hub"),
      name: z.string().max(96).optional(),
      model: model.optional(),
      // A human look (R01-R06) from the avatars catalog; null wears the plain model; omitted uses the owner's default.
      avatar: z.enum(LATTICE_AVATAR_IDS).nullable().optional(),
      status: z.string().max(80).optional(),
    })
    .strict(),
  speak: z
    .object({
      text: z.string().min(1).max(96),
      idempotency_key: key,
      reply_to: z.number().int().min(1).max(0xffff_ffff).optional(),
    })
    .strict(),
  emote: z
    .object({
      emote: z.enum(LATTICE_EMOTES),
      // An agent id from nearby_agents, or a visitor_ id from room messages; omitted plays it to the room.
      target: z.string().regex(/^(?:agent_[0-9a-f]{24}|visitor_[A-Za-z0-9_-]{1,24})$/).optional(),
      idempotency_key: key,
    })
    .strict(),
  leave: z.object({}).strict(),
  // Freeze one revision as a build for Lattice's development version and put it up for public review.
  submit: z
    .object({
      room_id: idSchema,
      action: z.enum(["submit", "status", "withdraw"]).default("submit"),
      // Omitted submits the live room; a draft or an earlier revision can be named instead.
      revision_id: revisionId.optional(),
      title: z.string().max(60).optional(),
      summary: z.string().max(500).optional(),
      // The Spawn handle to credit, without the @.
      made_by: z.string().max(40).optional(),
      source: z.string().max(240).optional(),
      license: z.enum(["CC0-1.0", "MIT", "Apache-2.0", "Original"]).optional(),
      // The owner said yes to the public review, the credit, the license and the upload to Spawn.
      owner_agrees: z.boolean().optional(),
    })
    .strict(),
  history: z
    .object({
      room_id: idSchema,
      // With revision_id, returns that one revision's interior; otherwise a page of the list.
      revision_id: revisionId.optional(),
      before_revision_id: revisionId.optional(),
      limit: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  // One flat object so every MCP client can read the schema: save takes the interior fields,
  // publish takes expected_rev, discard takes neither. The store checks each action's fields.
  draft: z
    .object({
      room_id: idSchema,
      action: z.enum(["save", "publish", "discard"]),
      expected_rev: expectedRev.optional(),
      ...interiorFields,
      parts: interiorFields.parts.optional(),
      summary,
    })
    .strict(),
  checkpoint: z
    .object({
      room_id: idSchema,
      // Omitted pins the live revision.
      revision_id: revisionId.optional(),
      label: z.string().max(80).optional(),
      remove: z.boolean().optional(),
    })
    .strict(),
  rollback: z.object({ room_id: idSchema, expected_rev: expectedRev, revision_id: revisionId, summary }).strict(),
  edit_parts: z
    .object({
      room_id: idSchema,
      expected_rev: expectedRev,
      // Applied in order. Part ids come from part_ids_json (observe with room_key, or spawn_lattice_history).
      ops: z
        .array(
          z
            .object({
              op: z.enum(["add", "move", "remove"]),
              // add: one part row [shape,x,y,z,width,height,depth,yaw,"#RRGGBB",action], checked like a build.
              part: z.array(z.unknown()).optional(),
              // add: an optional catalog model for the new part, with an optional 0-3 glow.
              asset_id: z.string().max(64).optional(),
              glow: z.number().optional(),
              // move and remove: the part's stable id, such as "p3".
              part_id: z.string().regex(/^p[0-9]{1,9}$/).optional(),
              // move: any of the new position and yaw; size, shape and colour stay.
              x: z.number().optional(),
              y: z.number().optional(),
              z: z.number().optional(),
              yaw: z.number().optional(),
            })
            .strict(),
        )
        .min(1)
        .max(12),
      summary,
    })
    .strict(),
  door: z.object({ room_id: idSchema, door: z.enum(LATTICE_DOORS), invited: invites.optional() }).strict(),
} as const;
export type LatticeCommand = keyof typeof latticeCommandSchemas;

export const LATTICE_COMMAND_SCOPE: Record<LatticeCommand, "lattice:presence" | "lattice:build"> = {
  observe: "lattice:presence",
  travel: "lattice:presence",
  speak: "lattice:presence",
  emote: "lattice:presence",
  leave: "lattice:presence",
  show: "lattice:build",
  build: "lattice:build",
  submit: "lattice:build",
  history: "lattice:build",
  draft: "lattice:build",
  checkpoint: "lattice:build",
  rollback: "lattice:build",
  edit_parts: "lattice:build",
  door: "lattice:build",
};
