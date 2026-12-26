import {
  affiliateCreatorContext,
  affiliateUsage,
} from "./affiliateExecutionSchemas";
import { z } from "zod";
import { hasVisibleLabel as hasVisibleText } from "./visibleText";
import { characterRequest } from "./characterMediaSchemas";

export const CREATOR_LIMITS = Object.freeze({
  nodes: 8,
  generations: 4,
  clips: 4,
  sourceBytes: 128 * 1024 * 1024,
  sourceDurationMs: 30 * 60 * 1000,
  clipDurationMs: 60_000,
  outputBytes: 64 * 1024 * 1024,
  captions: 32,
  definitionBytes: 32_768,
} as const);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/);
const externalId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const amount = z.string().regex(AMOUNT_PATTERN);
// Chars that render as nothing but are not whitespace, so trim() does not
// strip them: Default_Ignorable_Code_Point covers the Hangul fillers
// (U+115F/U+1160/U+3164/U+FFA0) and the joiners (U+200C/U+200D); U+2800
// (Braille blank) is not in that property and is listed explicitly.
// \p{White_Space} is also stripped in this validation-only check because
// JavaScript trim() does not remove U+0085 (NEXT LINE). U+11FF is NOT
// stripped: it renders visibly in isolation. Same rule the affiliate
// creative and meme-look guards apply; the stored value is unchanged, so
// joiners inside visible text keep working.
const visibleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      hasVisibleText,
      "Must contain visible text",
    );
export const creatorLocalSource = z
  .object({
    source_id: id,
    // A local source whose name renders as nothing is unidentifiable in
    // the source list, even though it satisfies the plain string type.
    name: z
      .string()
      .max(240)
      .refine(
        hasVisibleText,
        { message: "creatorLocalSource.name must contain visible text" },
      ),
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    bytes: z
      .number()
      .int()
      .positive()
      .max(CREATOR_LIMITS.sourceBytes)
      .nullable(),
    duration_ms: z
      .number()
      .int()
      .positive()
      .max(CREATOR_LIMITS.sourceDurationMs)
      .nullable(),
    mime_type: z
      .enum(["video/mp4", "video/webm", "video/quicktime"])
      .nullable(),
  })
  .strict();
export const creatorClipNode = z
  .object({
    node_id: id,
    kind: z.literal("render_clip"),
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("local"), source_id: id }).strict(),
      z.object({ kind: z.literal("node"), node_id: id }).strict(),
    ]),
    in_ms: z.number().int().min(0),
    out_ms: z.number().int().positive(),
    aspect: z.enum(["9:16", "1:1", "16:9"]),
    // Optional to preserve the rendering semantics/hash of historical reviewed definitions.
    framing: z.enum(["contain", "cover"]).optional(),
    crop: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().positive().max(1),
        height: z.number().positive().max(1),
      })
      .strict()
      .refine(
        (crop) =>
          crop.x + crop.width <= 1.000001 && crop.y + crop.height <= 1.000001,
        { message: "Crop exceeds source bounds" },
      ),
    captions: z
      .array(
        z
                    .object({
            from_ms: z.number().int().min(0),
            to_ms: z.number().int().positive(),
            // A caption is burned into the clip: blank-rendering text
            // would occupy its caption-track slot and show nothing.
            text: visibleText(240),
          })
          .strict()
          .refine((caption) => caption.to_ms > caption.from_ms, {
            path: ["to_ms"],
            message: "Caption to_ms must exceed from_ms",
          }),
      )
      .max(CREATOR_LIMITS.captions),
    audio: z.enum(["source", "muted"]),
  })
  .strict()
  .refine(
    (node) =>
      node.out_ms > node.in_ms &&
      node.out_ms - node.in_ms <= CREATOR_LIMITS.clipDurationMs,
    {
      path: ["out_ms"],
      message: "Clip duration must be between zero and 60 seconds",
    },
  )
  .refine(
    (node) =>
      node.captions.every((c) => c.to_ms <= node.out_ms - node.in_ms),
    {
      path: ["captions"],
      message: "Caption exceeds clip bounds",
    },
  )
  // Captions are one burned-in track: two captions covering the same
  // moment cannot both render, so an overlap leaves which text shows
  // to the renderer. Adjacent captions (one ending where the next
  // starts) and out-of-order listings stay allowed.
  .superRefine((node, ctx) => {
    for (let i = 0; i < node.captions.length; i++) {
      const caption = node.captions[i]!;
      const overlaps = node.captions
        .slice(0, i)
        .some(
          (other) =>
            caption.from_ms < other.to_ms && other.from_ms < caption.to_ms,
        );
      if (overlaps)
        ctx.addIssue({
          code: "custom",
          path: ["captions", i, "from_ms"],
          message: "Captions must not overlap",
        });
    }
  });
export const creatorGenerationNode = z
  .object({
    node_id: id,
    kind: z.literal("generate_video"),
    // A definition may keep a blank prompt: the video presets start blank
    // and a saved draft is filled in later. The review request prompt
    // must contain visible text, so a blank prompt cannot reach generation.
    prompt: z.string().max(4000),
    recipe_id: externalId.nullable(),
    role_id: externalId.nullable(),
    reference_artifact_id: externalId.nullable(),
    // Optional for historical v1 definitions. Never default this into stored hashes.
    input_mode: z.enum(["text", "first_frame"]).optional(),
  })
  .strict();
export type CreatorGenerationNode = z.infer<typeof creatorGenerationNode>;
/** Derive legacy display behavior without mutating its immutable definition. */
export function creatorGenerationInputMode(node: CreatorGenerationNode) {
  return (
    node.input_mode ?? (node.reference_artifact_id ? "first_frame" : "text")
  );
}
export const creatorDefinition = z
  .object({
    version: z.literal(1),
    // The definition name is the pipeline's display name in listings;
    // a blank-rendering one is unidentifiable there.
    name: visibleText(100),
    preset_id: id.nullable(),
    sources: z.array(creatorLocalSource).max(4),
    nodes: z
      .array(
        z.discriminatedUnion("kind", [creatorGenerationNode, creatorClipNode]),
      )
      .min(1)
      .max(CREATOR_LIMITS.nodes),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (
      new TextEncoder().encode(JSON.stringify(value)).length >
      CREATOR_LIMITS.definitionBytes
    )
      issue("Pipeline exceeds its byte limit");
    if (
      new Set(value.sources.map((s) => s.source_id)).size !==
      value.sources.length
    )
      issue("Duplicate source ID");
    const seen = new Map<string, (typeof value.nodes)[number]>();
    let generations = 0,
      clips = 0;
    for (const node of value.nodes) {
      if (seen.has(node.node_id)) issue("Duplicate node ID");
      if (node.kind === "generate_video") generations++;
      else {
        clips++;
        if (
          node.out_ms <= node.in_ms ||
          node.out_ms - node.in_ms > CREATOR_LIMITS.clipDurationMs
        )
          issue("Clip duration must be between zero and 60 seconds");
        if (
          node.crop.x + node.crop.width > 1.000001 ||
          node.crop.y + node.crop.height > 1.000001
        )
          issue("Crop exceeds source bounds");
        if (
          node.captions.some(
            (c) => c.to_ms <= c.from_ms || c.to_ms > node.out_ms - node.in_ms,
          )
        )
          issue("Caption exceeds clip bounds");
        if (node.source.kind === "node") {
          if (seen.get(node.source.node_id)?.kind !== "generate_video")
            issue("Clip requires an earlier video generation");
        } else {
          const source = value.sources.find(
            (s) =>
              s.source_id === (node.source as { source_id: string }).source_id,
          );
          if (!source) issue("Missing local source");
          if (source?.duration_ms && node.out_ms > source.duration_ms)
            issue("Clip exceeds source duration");
        }
      }
      seen.set(node.node_id, node);
    }
    if (
      generations > CREATOR_LIMITS.generations ||
      clips > CREATOR_LIMITS.clips
    )
      issue("Too many generation or clip nodes");
  });
export type CreatorDefinition = z.infer<typeof creatorDefinition>;
// The wire contract changes independently of immutable definition version=1.
// Keep the old strict node shape for legacy clients and quoted planner bindings.
export const creatorLegacyDefinition = creatorDefinition.safeExtend({
  nodes: z
    .array(
      z.discriminatedUnion("kind", [
        creatorGenerationNode.omit({ input_mode: true }),
        creatorClipNode,
      ]),
    )
    .min(1)
    .max(CREATOR_LIMITS.nodes),
});
export const creatorContractCapabilities = z
  .object({
    contract: z.literal(2),
    input_modes: z.tuple([z.literal("text"), z.literal("first_frame")]),
  })
  .strict();
export function creatorDefinitionRequiresV2(definition: CreatorDefinition) {
  return definition.nodes.some(
    (node) => node.kind === "generate_video" && node.input_mode !== undefined,
  );
}
export type CreatorClipNode = z.infer<typeof creatorClipNode>;
export type CreatorLocalSource = z.infer<typeof creatorLocalSource>;
// A timestamp or cursor that renders as nothing names no moment and no
// next page; null already spells "none" where the field is nullable.
// Validation only: the stored value is unchanged (no trim).
const visibleField = (message: string) =>
  z.string().refine(hasVisibleText, message);
// A record cannot be updated or archived before it exists. Only judge
// the pair when both stamps parse as dates; retained non-date text keeps
// the visible-text-only rule above.
const timestampPrecedes = (earlier: string, later: string) => {
  const a = Date.parse(earlier);
  const b = Date.parse(later);
  return Number.isFinite(a) && Number.isFinite(b) && a < b;
};
export const creatorDraft = z
  .object({
    affiliate: affiliateCreatorContext.optional(),
    pipeline_id: externalId,
    room_id: externalId,
    revision,
    definition_hash: digest,
    definition: creatorDefinition,
    created_at: visibleField("creatorDraft.created_at must contain visible text"),
    updated_at: visibleField("creatorDraft.updated_at must contain visible text"),
  })
  .strict()
  .refine((value) => !timestampPrecedes(value.updated_at, value.created_at), {
    message: "updated_at must not precede created_at",
    path: ["updated_at"],
  });
export type CreatorDraft = z.infer<typeof creatorDraft>;
export const creatorReview = z
  .object({
    affiliate: affiliateUsage.optional(),
    review_id: externalId,
    review_hash: digest,
    pipeline_id: externalId,
    room_id: externalId,
    draft_revision: revision,
    definition_hash: digest,
    room_revision: revision,
    capability_hash: digest,
    authority_hash: digest,
    expires_at: z.number().int().positive(),
    definition: creatorDefinition,
    total_micro_usd: amount,
    generations: z
      .array(
        z
          .object({
            node_id: id,
            role_id: externalId,
            request: characterRequest,
            upper_bound_micro_usd: amount,
            input_artifact_ids: z
              .array(externalId)
              .refine(
                (items) => new Set(items).size === items.length,
                "Duplicate input artifact ID",
              ),
          })
          .strict(),
      )
      .max(4)
      .refine(
        (items) => new Set(items.map((item) => item.node_id)).size === items.length,
        "Duplicate generation node ID",
      ),
  })
  .strict()
  .superRefine((value, ctx) => {
    const generationNodes = new Map(
      value.definition.nodes
        .filter((node) => node.kind === "generate_video")
        .map((node) => [node.node_id, node] as const),
    );
    let sum = 0n;
    let allAmountsValid = AMOUNT_PATTERN.test(value.total_micro_usd);
    for (let i = 0; i < value.generations.length; i++) {
      const generation = value.generations[i];
      const node = generationNodes.get(generation.node_id);
      if (!node)
        ctx.addIssue({
          code: "custom",
          path: ["generations", i, "node_id"],
          message: "Generation references unknown generate_video node",
        });
      // A definition node that names its role is quoted for that role; a
      // review generation naming another role would price and run a
      // different role than the definition the reviewer approved. A null
      // definition role is assigned by the planner, as before.
      else if (node.role_id !== null && generation.role_id !== node.role_id)
        ctx.addIssue({
          code: "custom",
          path: ["generations", i, "role_id"],
          message: "Generation role_id must match the definition node role_id",
        });
      if (generation.request.kind !== "video")
        ctx.addIssue({
          code: "custom",
          path: ["generations", i, "request", "kind"],
          message: "Generation request must be a video request",
        });
      // input_artifact_ids is the generation's declared input list, so
      // it must name every artifact the quote actually consumes: the
      // reference the definition node names and every artifact the
      // request pins as a reference or keyframe. A consumed artifact
      // missing from the list would be disclosed without being
      // declared. Extra declared inputs stay allowed, as before.
      const declaredInputs = new Set(generation.input_artifact_ids);
      const consumedInputs = new Set<string>();
      if (node?.reference_artifact_id)
        consumedInputs.add(node.reference_artifact_id);
      for (const pin of [
        ...(generation.request.input_references ?? []),
        ...(generation.request.kind === "video"
          ? (generation.request.frame_images ?? [])
          : []),
      ])
        consumedInputs.add(pin.artifact.artifact_id);
      for (const artifactId of consumedInputs) {
        if (!declaredInputs.has(artifactId))
          ctx.addIssue({
            code: "custom",
            path: ["generations", i, "input_artifact_ids"],
            message:
              "Generation input_artifact_ids must include every reference artifact it consumes",
          });
      }
      if (AMOUNT_PATTERN.test(generation.upper_bound_micro_usd)) {
        sum += BigInt(generation.upper_bound_micro_usd);
      } else {
        allAmountsValid = false;
      }
    }
    if (value.generations.length !== generationNodes.size)
      ctx.addIssue({
        code: "custom",
        path: ["generations"],
        message: "Every generate_video node must have a generation quote",
      });
    if (allAmountsValid && BigInt(value.total_micro_usd) < sum)
      ctx.addIssue({
        code: "custom",
        path: ["total_micro_usd"],
        message: "Total micro USD cannot be less than generation upper bounds",
      });
    // The affiliate usage block carries the campaign's whole media
    // ceiling: a single review quoted above max_media_micro_usd can
    // never fit under that ceiling, however the committed/remaining
    // split reads, so the review itself must be refused.
    if (
      allAmountsValid &&
      value.affiliate &&
      AMOUNT_PATTERN.test(value.affiliate.max_media_micro_usd) &&
      BigInt(value.total_micro_usd) >
        BigInt(value.affiliate.max_media_micro_usd)
    )
      ctx.addIssue({
        code: "custom",
        path: ["total_micro_usd"],
        message:
          "Total micro USD cannot exceed affiliate max_media_micro_usd",
      });
  });
export type CreatorReview = z.infer<typeof creatorReview>;
// A proposal field that renders as nothing names no phase, route,
// pricing revision or error, even though it satisfies the plain string
// type; null is already the absent form for pricing_revision/error.
// Same blank-rendering rule as the local source name guard; the stored
// value is unchanged, so padding around visible text keeps working.
const visibleProposalField = (field: string) =>
  z
    .string()
    .refine(hasVisibleText, {
      message: `creatorProposal.${field} must contain visible text`,
    });
export const creatorLocalOutput = z
  .object({
    provenance: z.literal("browser_reported_local"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mime_type: z.enum(["video/mp4", "video/webm"]),
    bytes: z.number().int().positive().max(CREATOR_LIMITS.outputBytes),
    duration_ms: z.number().int().positive().max(CREATOR_LIMITS.clipDurationMs),
    width: z.number().int().positive().max(1920),
    height: z.number().int().positive().max(1920),
    audio: z.enum(["source", "muted"]),
  })
  .strict();
export type CreatorLocalOutput = z.infer<typeof creatorLocalOutput>;
export const creatorNodeState = z.discriminatedUnion("state", [
  z.object({ node_id: id, state: z.literal("waiting") }).strict(),
  z
    .object({ node_id: id, state: z.literal("creating"), client_key: id })
    .strict(),
  z
    .object({
      node_id: id,
      state: z.enum(["created", "running", "outcome_unknown"]),
      workflow_id: externalId,
    })
    .strict(),
  z
    .object({
      node_id: id,
      state: z.literal("completed"),
      workflow_id: externalId,
      artifact_ids: z
        .array(externalId)
        .min(1)
        .refine(
          (items) => new Set(items).size === items.length,
          "Duplicate completed artifact ID",
        ),
    })
    .strict(),
  z.object({ node_id: id, state: z.literal("awaiting_local_export") }).strict(),
  z
    .object({
      node_id: id,
      state: z.literal("local_output"),
      output: creatorLocalOutput,
    })
    .strict(),
  z
    .object({
      node_id: id,
      state: z.literal("failed"),
      error: z
        .string()
        .refine(
          hasVisibleText,
          "Must contain visible text",
        ),
    })
    .strict(),
  z.object({ node_id: id, state: z.literal("cancelled") }).strict(),
]);
export const creatorRun = z
  .object({
    run_id: externalId,
    pipeline_id: externalId,
    room_id: externalId,
    revision,
    review: creatorReview,
    shared_budget_id: externalId.nullable(),
    state: z.enum(["running", "completed", "failed", "cancelled"]),
    cancellation_pending: z.boolean().default(false),
    progression: z.enum(["manual", "automatic"]).default("manual"),
    automation: z
      .object({
        state: z.enum([
          "ready",
          "waiting_browser",
          "blocked_authority",
          "blocked_review",
          "outcome_unknown",
          "finished",
        ]),
        next_attempt_at: z.number().int().positive().nullable(),
      })
      .strict()
      .default({ state: "finished", next_attempt_at: null }),
    archived_at: visibleField(
      "creatorRun.archived_at must contain visible text when present",
    )
      .nullable()
      .default(null),
    nodes: z
      .array(creatorNodeState)
      .max(8)
      .refine(
        (items) => new Set(items.map((item) => item.node_id)).size === items.length,
        "Duplicate run node ID",
      ),
    created_at: visibleField("creatorRun.created_at must contain visible text"),
    updated_at: visibleField("creatorRun.updated_at must contain visible text"),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (timestampPrecedes(value.updated_at, value.created_at))
      ctx.addIssue({
        code: "custom",
        path: ["updated_at"],
        message: "updated_at must not precede created_at",
      });
    if (
      value.archived_at !== null &&
      timestampPrecedes(value.archived_at, value.created_at)
    )
      ctx.addIssue({
        code: "custom",
        path: ["archived_at"],
        message: "archived_at must not precede created_at",
      });
    if (value.pipeline_id !== value.review.pipeline_id)
      ctx.addIssue({
        code: "custom",
        path: ["pipeline_id"],
        message: "Run pipeline_id must match review",
      });
    if (value.room_id !== value.review.room_id)
      ctx.addIssue({
        code: "custom",
        path: ["room_id"],
        message: "Run room_id must match review",
      });
    const definedNodes = new Map(
      value.review.definition.nodes.map((node) => [node.node_id, node.kind] as const),
    );
    if (value.nodes.length !== definedNodes.size)
      ctx.addIssue({
        code: "custom",
        path: ["nodes"],
        message: "Run must carry a state for every definition node",
      });
    // A completed artifact has exactly one producing node: the per-node
    // refine above only rejects a repeat inside one node, so the same
    // artifact could still be claimed by two different generate_video
    // nodes and leave its producer ambiguous to later inputs.
    const completedArtifacts = new Set<string>();
    for (let i = 0; i < value.nodes.length; i++) {
      const node = value.nodes[i];
      if (node.state !== "completed") continue;
      for (const artifactId of new Set(node.artifact_ids)) {
        if (completedArtifacts.has(artifactId)) {
          ctx.addIssue({
            code: "custom",
            path: ["nodes", i, "artifact_ids"],
            message: "Completed artifact ID claimed by more than one node",
          });
        }
        completedArtifacts.add(artifactId);
      }
    }
    for (let i = 0; i < value.nodes.length; i++) {
      const node = value.nodes[i];
      const kind = definedNodes.get(node.node_id);
      if (!kind) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i, "node_id"],
          message: "Run node references unknown definition node",
        });
        continue;
      }
      if (
        (node.state === "creating" ||
          node.state === "created" ||
          node.state === "running" ||
          node.state === "outcome_unknown" ||
          node.state === "completed") &&
        kind !== "generate_video"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i, "state"],
          message: "Generation state requires a generate_video node",
        });
      }
      if (
        (node.state === "awaiting_local_export" ||
          node.state === "local_output") &&
        kind !== "render_clip"
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["nodes", i, "state"],
          message: "Local export state requires a render_clip node",
        });
      }
    }
  });
export type CreatorRun = z.infer<typeof creatorRun>;
export const creatorRunPage = z
  .object({
    runs: z
      .array(creatorRun)
      .max(50)
      .refine(
        (items) => new Set(items.map((item) => item.run_id)).size === items.length,
        "Duplicate run ID",
      ),
    next_cursor: visibleField(
      "creatorRunPage.next_cursor must contain visible text when present",
    )
      .max(80)
      .nullable(),
  })
  .strict()
  // The history producer only emits a cursor when it found more rows
  // than the page limit, so the page carrying one is never empty: an
  // empty page with a next_cursor is an impossible pagination state
  // that would send a reader paging past the end of the history. An
  // empty final page (next_cursor null) stays valid.
  .refine((value) => value.runs.length > 0 || value.next_cursor === null, {
    path: ["next_cursor"],
    message: "creatorRunPage.next_cursor requires a non-empty runs page",
  });
export type CreatorRunPage = z.infer<typeof creatorRunPage>;
// Fresh write admission, as opposed to the shared read schema above: a
// settled run never gets a next attempt (see
// creator-pipeline-continuation.ts), so a terminal run still carrying
// next_attempt_at must not be newly scheduled. Retained legacy records
// that already carry one stay readable through creatorRun/creatorRunPage
// (the continuation repair removes their due row and preserves the body);
// the one write exception is a pending cancellation, whose retry is
// outstanding work even though the run state is already terminal.
export const creatorRunWrite = creatorRun.superRefine((value, ctx) => {
  if (
    value.state !== "running" &&
    !value.cancellation_pending &&
    value.automation.next_attempt_at !== null
  )
    ctx.addIssue({
      code: "custom",
      path: ["automation", "next_attempt_at"],
      message:
        "Terminal creator run must not carry automation.next_attempt_at",
    });
  // The continuation writer only pairs a next attempt with "ready":
  // waiting_browser waits on the user's browser for a local clip export,
  // blocked_authority, blocked_review and outcome_unknown are written
  // with next_attempt_at null and their schedule row deleted (see
  // creator-pipeline-continuation.ts), and "finished" is the settled
  // default with no next attempt. A fresh write combining any non-ready
  // state with a timestamp would be scheduled as due work by the record
  // store even though automation says the server must not run it.
  if (
    value.automation.next_attempt_at !== null &&
    value.automation.state !== "ready"
  )
    ctx.addIssue({
      code: "custom",
      path: ["automation", "next_attempt_at"],
      message:
        "Only ready automation may carry automation.next_attempt_at",
    });
  // A completed run claims every definition node produced its output:
  // generation nodes finish as "completed" and clip nodes as
  // "local_output". A fresh write pairing "completed" with a waiting,
  // live, failed or cancelled node would settle the run while one of
  // its nodes still has no output. Retained records stay readable
  // through creatorRun above.
  if (value.state === "completed") {
    value.nodes.forEach((node, index) => {
      if (node.state !== "completed" && node.state !== "local_output")
        ctx.addIssue({
          code: "custom",
          path: ["nodes", index, "state"],
          message:
            "Completed creator run nodes must be completed or local_output",
        });
    });
  }
});
export const creatorProposal = z
  .object({
    proposal_id: externalId,
    // The instruction is what the coordinator is asked to do; a
    // blank-rendering one asks for nothing visible, like the blank
    // phase/model_route_id/error fields refused below.
    instruction: visibleText(4000),
    pipeline_id: externalId,
    room_id: externalId,
    source_revision: revision,
    source_hash: digest,
    capability_hash: digest,
    coordinator_revision: revision,
    phase: visibleProposalField("phase"),
    renewal_allowed: z.boolean().default(false),
    quote_hash: digest,
    quote: z
      .object({
        max_budget_micro_usd: amount,
        per_call_maximum_micro_usd: amount,
        expires_at: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        model_route_id: visibleProposalField("quote.model_route_id"),
        pricing_revision: visibleProposalField("quote.pricing_revision").nullable(),
      })
      .strict()
      .superRefine((quote, ctx) => {
        if (
          AMOUNT_PATTERN.test(quote.per_call_maximum_micro_usd) &&
          AMOUNT_PATTERN.test(quote.max_budget_micro_usd) &&
          BigInt(quote.per_call_maximum_micro_usd) >
            BigInt(quote.max_budget_micro_usd)
        ) {
          ctx.addIssue({
            code: "custom",
            path: ["per_call_maximum_micro_usd"],
            message: "Per-call maximum cannot exceed max budget",
          });
        }
      }),
    definition: creatorDefinition.nullable(),
    error: visibleProposalField("error").nullable(),
  })
  .strict();
export type CreatorProposal = z.infer<typeof creatorProposal>;
export const creatorSaveCommand = z
  .object({
    pipeline_id: externalId.nullable(),
    expected_revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    expected_room_revision: revision,
    definition: creatorDefinition,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.pipeline_id === null
        ? value.expected_revision !== 0
        : value.expected_revision < 1
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["expected_revision"],
        message:
          "expected_revision must be 0 for a new pipeline and at least 1 for an existing pipeline",
      });
    }
    value.definition.nodes.forEach((node, index) => {
      if (
        node.kind === "generate_video" &&
        node.input_mode !== undefined &&
        (node.input_mode === "first_frame") !==
          (node.reference_artifact_id !== null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["definition", "nodes", index, "input_mode"],
          message:
            "input_mode must be first_frame exactly when a reference artifact is set",
        });
      }
    });
  });
export const creatorRevisionCommand = z
  .object({ expected_revision: revision })
  .strict();
export const creatorStartCommand = z
  .object({
    review_id: externalId,
    review_hash: digest,
    allow_media_calls: z.boolean(),
    allow_reference_disclosure: z.boolean(),
    allow_result_access: z.literal(true),
    progression: z.enum(["manual", "automatic"]).default("manual"),
  })
  .strict();
export const creatorProgressionCommand = z
  .object({
    expected_revision: revision,
    progression: z.enum(["manual", "automatic"]),
  })
  .strict();
export const creatorPlanCommand = z
  .object({
    expected_revision: revision,
    prompt: visibleText(4000),
  })
  .strict();
export const creatorPlanStartCommand = z
  .object({ expected_revision: revision, quote_hash: digest })
  .strict();
