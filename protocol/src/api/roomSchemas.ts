import { z } from "zod";
import { hasVisibleLabel as hasVisibleText } from "./visibleText";
import { roomMods } from "./modRefSchemas";
import { task } from "./schemas";
import { retainedMemeLookCatalogue } from "./memeLookSchemas";
import { discoveryWorkspace } from "./discoveryWorkspace";
import { roomPrivacySchema } from "./roomPrivacy";
import { backroomManifestSchema } from "../../spawn-backend/src/core/platform-room-seed-manifest";
const s = z.string(),
  id = s.min(1),
  n = z.number().int().nonnegative(),
  pos = z.number().int().positive();
// A record cannot be updated before it exists. Only refuse the pair when
// both stamps parse as dates, so retained non-date text keeps its current
// visible-text-only rule (the same rule creatorDraft/creatorRun apply).
const timestampPrecedes = (later: string, earlier: string) => {
  const a = Date.parse(later);
  const b = Date.parse(earlier);
  return Number.isFinite(a) && Number.isFinite(b) && a < b;
};
// Blank-rendering text (Default_Ignorable, U+2800, Hangul fillers,
// White_Space, Cc, annotation U+FFF9..U+FFFB and Egyptian format
// U+13430..U+1343F) displays as nothing, so it cannot name a file or
// say why something is blocked. Validation only; stored values are
// unchanged. Shared by the code_review finding rule and the reason
// checks below (hasVisibleReasonText).
export const kind = z.enum([
  "coding",
  "art",
  "video",
  "research",
  "live_avatar",
  "trading",
]);
export const role = z.object({
  role_id: id,
  role: z.enum([
    "builder",
    "reviewer",
    "researcher",
    "synthesizer",
    "artist",
    "director",
    "editor",
    "presenter",
    "specialist",
  ]),
  agent_id: id,
  agent_version: pos,
  assigned_at: s,
});
// Duplicate key for research questions and shot ids, mirroring
// duplicateTextKey in backrooms/check.mjs: its keyInput strips
// non-content fillers before trimming. The strip uses the
// Default_Ignorable set BLANK_RENDERING above is built on (plus the
// Braille/Hangul blank fillers, annotation anchors and Egyptian
// format controls), not a hand list, so respellings with e.g.
// U+2063 or a tag character key as the plain entry too; the two
// joiners are excepted below. Then NFKC folding of
// compatibility respellings and internal-whitespace collapsing, with
// case distinct. Without the filler strip, a question or shot id
// respelled with an invisible filler rendered as the plain entry
// while keying differently, letting the same entry in twice; joiners
// (U+200C/U+200D) shape the rendered words and stay in the key. The
// fold is narrowed so different quantities stay
// different entries: a vulgar fraction directly after a digit is a
// mixed number (1\u00BD is one and a half, not 11/2), so the
// whole-number boundary NFKC would erase is marked first, and a
// superscript or subscript is not its baseline character (x\u00B2 is
// not x\u2082 or x2), so its position is marked too. The private-use
// marks are stripped from the input first so literal text cannot
// forge them. A standalone fraction still folds to 1/2. The complete
// England, Scotland and Wales flags are tag sequences: each renders as
// its own visible flag, so they stay in the key, while a stray tag
// character is still stripped as a filler.
const duplicateTextKey = (value: string) =>
  value
    .replace(
      /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|(?![\u200c\u200d])[\p{Default_Ignorable_Code_Point}\u2800\u115f\u1160\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu,
      (_filler, flag: string | undefined) => flag ?? "",
    )
    .trim()
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    .replace(/[\u2044\u2215]/gu, "/")
    .replace(/[\ufe0e\ufe0f\u20e3\ufeff\u034f]/gu, "")
    .replace(/\s+/gu, " ");

export const config = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("trading"),
      mode: z.literal("paper"),
      preset: z.literal("index_allocation_v1"),
    })
    .strict(),
  z.object({
    kind: z.literal("coding"),
    language: s.nullable(),
    repository_label: s.nullable(),
  }),
  z.object({ kind: z.literal("art"), style_notes: s }),
  z.object({
    kind: z.literal("video"),
    workspace_mode: z.literal("clips").optional(),
    mods: roomMods.optional(),
    tool: z.enum(["clips", "memes", "affiliate"]).optional(),
    meme_looks: retainedMemeLookCatalogue.optional(),
    storyboard: s,
    shots: z
      .array(
        z.object({
          shot_id: id,
          description: s,
          duration_seconds: z
            .number()
            .finite()
            .nonnegative()
            .nullable()
            .refine(
              (v) => v === null || (v >= 0.1 && v <= 600),
              {
                message: "duration_seconds must be null or between 0.1 and 600",
              },
            ),
        }),
      )
      // No .min()/.max() here: this is the shared room-read parser, and
      // CONTRIBUTING.md keeps empty video drafts valid and leaves retained
      // over-limit rooms to the server's compatibility rules. The
      // 32-shot cap applies to new writes (spawn_create_room /
      // spawn_configure_room) and to backrooms/check.mjs templates.
      .superRefine((shots, ctx) => {
        const seen = new Set<string>();
        for (let i = 0; i < shots.length; i++) {
          // Ids compare after trimming, NFKC normalization and internal-
          // whitespace collapsing, like backrooms/check.mjs:
          // "intro" and " intro " (or composed / decomposed spellings, a
          // fullwidth or circled respelling, or "my shot" and "my  shot")
          // are one id; case stays distinct.
          const shotId = duplicateTextKey(shots[i]!.shot_id);
          if (seen.has(shotId)) {
            ctx.addIssue({
              code: "custom",
              path: [i, "shot_id"],
              message: "Duplicate shot_id in shots",
            });
          }
          seen.add(shotId);
        }
      }),
  }),
  z.object({
    kind: z.literal("research"),
    questions: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          // Same 2048 cap backrooms/check.mjs enforces for templates —
          // but that cap is UTF-8 *bytes* (TextEncoder), while Zod's
          // .max() counts UTF-16 code units, so the byte refine below
          // is what actually aligns the two for non-ASCII text.
          .max(2048)
          .refine((value) => new TextEncoder().encode(value).length <= 2048, {
            message: "Question must be at most 2048 bytes",
          }),
      )
      // No .min()/.max() here either: empty research drafts stay valid
      // and retained rooms with more than 16 questions must still decode
      // (CONTRIBUTING.md). New writes and backrooms/check.mjs
      // templates keep the 1-16 bound.
      .superRefine((questions, ctx) => {
        // Questions compare after trimming, NFKC normalization and
        // internal-whitespace collapsing, like shot ids: composed/
        // decomposed or compatibility spellings of the same question are
        // one question, and so is the same question asked with a double
        // space, a tab, or edge padding. backrooms/check.mjs rejects
        // both duplicates in templates too.
        const seen = new Set<string>();
        for (let i = 0; i < questions.length; i++) {
          const key = duplicateTextKey(questions[i]!);
          if (seen.has(key)) {
            ctx.addIssue({
              code: "custom",
              path: [i],
              message: "Duplicate question in questions",
            });
          }
          seen.add(key);
        }
      }),
    citation_policy: z.literal("provided_sources_only"),
  }),
  z.object({
    kind: z.literal("live_avatar"),
    persona: s,
    scene: s,
    feed_mode: z.literal("text"),
  }),
]);
// Reuse the research branch's length, byte and duplicate-key rules. Only
// new writes add visibility; retained rooms keep the original reader grammar.
export const researchConfigForWrite = config.options[4].superRefine((value, ctx) => {
  value.questions.forEach((question, index) => {
    if (!hasVisibleText(question)) ctx.addIssue({ code: "custom",
      path: ["questions", index], message: "Question must contain visible text" });
  });
});
export const context = z.object({
  context_id: id,
  kind: z.enum(["note", "source_file", "reference"]),
  title: s,
  text: s,
  path: s.nullable(),
  url: s.nullable(),
  content_hash: s,
  provenance: z.literal("owner_provided_unverified"),
  created_at: s,
});
const verdict = z.enum(["approve", "request_changes"]);
export const artifactKind = z.enum([
  "text",
  "code_diff",
  "code_review",
  "code_diff_review",
  "research_findings",
  "image",
  "video",
  "storyboard",
]);
export const content = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: s }),
  z.object({ type: z.literal("code_diff"), summary: s, diff: s }),
  z.object({
    type: z.literal("code_review"),
    summary: s,
    verdict,
    findings: z.array(
      z
        .object({
          severity: z.enum(["info", "warning", "error"]),
          file: s.nullable(),
          line: pos.nullable(),
          message: s,
        })
        // A line number names a place in a file: without the file (or
        // with a blank-rendering one such as "\u200b" or "\uFFF9",
        // which trim() alone lets through) the finding points at line
        // N of nothing, so a reader cannot locate what it flags.
        .refine(
          (finding) =>
            finding.line === null ||
            (finding.file !== null && hasVisibleText(finding.file)),
          {
            path: ["line"],
            message: "code_review finding line requires a file",
          },
        ),
    ),
  }),
  z
    .object({
      type: z.literal("code_diff_review"),
      diff_artifact_id: id,
      review_artifact_id: id,
      verdict,
    })
    .refine((value) => value.diff_artifact_id !== value.review_artifact_id, {
      path: ["review_artifact_id"],
      message: "review_artifact_id must differ from diff_artifact_id",
    }),
  z.object({
    type: z.literal("research_findings"),
    summary: s,
    findings: z.array(
      z.object({
        claim: s,
        // The backend can store a finding that cites one context twice.
        // This schema reads stored rooms, so refusing the repeat here
        // would make the whole room unreadable (#955, #768).
        citation_context_ids: z.array(id),
      }),
    ),
  }),
  z.object({
    type: z.literal("media"),
    url: s,
    mime_type: z.enum([
      "image/png",
      "image/jpeg",
      "image/webp",
      "video/mp4",
      "video/webm",
    ]),
    caption: s,
  }),
  z.object({ type: z.literal("storyboard"), text: s }),
]);
export const artifact = z.object({
  artifact_id: id,
  room_id: id,
  kind: artifactKind,
  title: s,
  content,
  status: z.enum(["proposed", "reviewed", "accepted", "rejected"]),
  revision: pos,
  content_hash: s,
  provenance: z.object({
    source: z.enum([
      "owner_provided_unverified",
      "model_generated",
      "workflow_derived",
    ]),
    task_id: id.nullable(),
    run_id: id.nullable(),
    workflow_id: id.nullable(),
    agent_id: id.nullable(),
    agent_version: pos.nullable(),
    context_ids: z.array(id),
    input_artifact_ids: z.array(id),
    execution_mode: z.enum(["none", "injected_test", "live"]),
  }),
  created_at: s,
  updated_at: s,
}).superRefine((value, ctx) => {
  if (timestampPrecedes(value.updated_at, value.created_at)) {
    ctx.addIssue({
      code: "custom",
      path: ["updated_at"],
      message: "updated_at must not precede created_at",
    });
  }
  const validContent =
    value.kind === "image"
      ? value.content.type === "media" &&
        value.content.mime_type.startsWith("image/")
      : value.kind === "video"
        ? value.content.type === "media" &&
          value.content.mime_type.startsWith("video/")
        : value.content.type === value.kind;
  if (!validContent) {
    ctx.addIssue({
      code: "custom",
      path: ["content"],
      message: `Artifact content does not match kind ${value.kind}`,
    });
  }
  // agent_version is a revision of one agent: without agent_id it
  // attributes the artifact to a version of nobody in particular.
  if (
    value.provenance.agent_version !== null &&
    value.provenance.agent_id === null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["provenance", "agent_version"],
      message: "Artifact provenance agent_version requires agent_id",
    });
  }
  // Task runs name their task; generated image/video runs legitimately
  // have no task (native media materialization). Provenance naming a run
  // without its task attributes the artifact to an attempt of
  // nothing (the same rule workflow steps follow for run_id).
  if (
    value.provenance.run_id !== null &&
    ((value.provenance.task_id === null && value.kind !== "image" && value.kind !== "video") ||
      (value.provenance.task_id !== null && !hasVisibleText(value.provenance.task_id)))
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["provenance", "run_id"],
      message: "Artifact provenance run_id requires task_id",
    });
  }
  // Symmetrically, a blank-rendering run_id names no run at all.
  if (
    value.provenance.run_id !== null &&
    !hasVisibleText(value.provenance.run_id)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["provenance", "run_id"],
      message: "Artifact provenance run_id must contain visible text",
    });
  }
  const checkUniqueProvenanceIds = (
    items: readonly string[],
    field: string,
  ) => {
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      const key = items[i]!;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["provenance", field, i],
          message: `Duplicate ${field} in artifact provenance`,
        });
      }
      seen.add(key);
    }
  };
  checkUniqueProvenanceIds(value.provenance.context_ids, "context_ids");
  checkUniqueProvenanceIds(
    value.provenance.input_artifact_ids,
    "input_artifact_ids",
  );
  // An artifact cannot be its own input, nor the diff/review it bundles:
  // provenance and code_diff_review references name the earlier artifacts
  // this one was derived from, so a self-reference is a derivation cycle
  // of length one.
  const selfInput = value.provenance.input_artifact_ids.indexOf(
    value.artifact_id,
  );
  if (selfInput !== -1) {
    ctx.addIssue({
      code: "custom",
      path: ["provenance", "input_artifact_ids", selfInput],
      message: "Artifact must not list itself in input_artifact_ids",
    });
  }
  if (
    value.content.type === "code_diff_review" &&
    (value.content.diff_artifact_id === value.artifact_id ||
      value.content.review_artifact_id === value.artifact_id)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["content"],
      message: "code_diff_review must not reference its own artifact",
    });
  }
});
const attempt = z.enum([
  "queued",
  "running",
  "awaiting_input",
  "succeeded",
  "failed",
  "cancelled",
]);
// A link identifier that renders as nothing (empty, whitespace, zero-width,
// braille blank) names no task, run, role, agent, workflow or artifact: the
// run schema already refuses blank-rendering run identifiers, and a link
// carrying one could never match the run it claims to link. workflow_id
// stays nullable for links with no workflow.
const taskLinkId = (field: string) =>
  s.refine(
    hasVisibleText,
    { message: `taskLink.${field} must contain visible text` },
  );
export const taskLink = z.object({
  task_id: taskLinkId("task_id"),
  run_id: taskLinkId("run_id"),
  role_id: taskLinkId("role_id"),
  agent_id: taskLinkId("agent_id"),
  agent_version: pos,
  workflow_id: taskLinkId("workflow_id").nullable(),
  state: attempt,
  artifact_ids: z
    .array(taskLinkId("artifact_ids"))
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Duplicate artifact_id in taskLink.artifact_ids",
    }),
  created_at: s,
});
// Same blank-rendering rule characterMediaSchemas applies to unavailable
// reasons: trim() alone lets U+2800 / Hangul fillers / zero-widths through,
// so a reason made only of them reads as "a reason was given" while
// displaying as nothing. Keep this alias distinct from token text helpers.
const hasVisibleReasonText = hasVisibleText;
export const capability = z.object({
  name: z.enum([
    "room.context",
    "room.artifacts",
    "text.generate",
    "coding.diff_review",
    "coding.repository_write",
    "research.cited_findings",
    "research.web_search",
    "art.image_generate",
    "video.render",
    "avatar.live_session",
    "trading.paper",
    "trading.live",
    "media.upload",
  ]),
  available: z.boolean(),
  reason: s.nullable(),
  execution_mode: z.enum(["none", "disabled", "injected_test", "live"]),
  requires_confirmation: z.boolean(),
}).refine((value) => !value.available || value.reason === null, {
  path: ["reason"],
  message: "Available capability must not include a reason",
}).refine(
  (value) =>
    value.available ||
    (value.reason !== null && hasVisibleReasonText(value.reason)),
  {
    path: ["reason"],
    message: "Unavailable capability must include a reason",
  },
).refine((value) => !value.available || value.execution_mode !== "disabled", {
  path: ["execution_mode"],
  message: "Available capability must not have a disabled execution mode",
});
// These are retained, inert definitions. Parsing preserves their bytes and
// shape; current ownership, dependency digests and execution authority are
// still checked by the room operations before use.
const backroom = backroomManifestSchema.shape;
const nativeRole = role.shape.role.exclude(["specialist"]);
const discoveryDefinition = z.strictObject({
  id, name: id, district: id, topic: id, capability: id,
  tags: z.array(s), brief: s, method: id, workspaceKind: kind,
  nativeCapabilities: z.array(capability.shape.name), requirements: s,
  residents: z.array(z.strictObject({
    id, name: id, kind: z.enum(["agent", "human"]), instruction: id,
    nativeRole: nativeRole.optional(),
  })),
  workflow: z.array(z.strictObject({
    id, roleId: id, action: id,
    manualEvidence: z.enum(["record", "image", "video"]).optional(),
    inputStepIds: z.array(id).optional(),
  })),
  output: id, acceptance: id,
  exchanges: z.array(z.strictObject({ target: id, description: id })),
});
const platformDefinition = z.strictObject({
  seed_id: id, template_version: pos, name: id, description: s,
  mapping_status: z.literal("editable_proposed_default"), kind, purpose: id,
  input_brief: id, config,
  roles: z.array(z.strictObject({ role: nativeRole, instructions: id })),
  contact_role: nativeRole, output_sections: z.array(id), deliverable_brief: id,
  required_work_capabilities: z.array(capability.shape.name),
  optional_work_capabilities: z.array(capability.shape.name),
});
const retainedDependencies = z.strictObject({
  services: backroom.services,
  custodian: backroom.custodian,
  native_stages: backroom.native_stages,
  declared_capabilities: backroom.declared_capabilities,
  definition_sha256: backroom.definition_sha256,
  definition: z.union([discoveryDefinition, platformDefinition, z.null()]),
});
const retainedSkill = backroom.skills.element.extend({
  service_id: backroom.skills.element.shape.service_id.optional(),
  dependency_digests: z.array(backroom.manifest_sha256),
  instructions: s.min(1).max(4096).regex(/\S/).optional(),
});
export const room = z
  .object({
    owner_id: id.optional(),
    campus_id: backroom.campus_id.optional(),
    cloned_from_room_id: backroom.room_id.optional(),
    cloned_from_manifest_sha256: backroom.manifest_sha256.optional(),
    skill_dependencies: retainedDependencies.optional(),
    skills: z.array(retainedSkill).max(64).optional(),
    stage_instructions: z.record(backroom.skills.element.shape.skill_id,
      s.min(1).max(4096).regex(/\S/)).refine((value) => Object.keys(value).length <= 64).optional(),
    local_capability_tags: z.array(backroom.skills.element.shape.skill_id).max(64).optional(),
    skills_manifest_sha256: backroom.manifest_sha256.optional(),
    discovery: discoveryWorkspace.optional(),
    privacy: roomPrivacySchema.optional(),
    workspace_access_policy: z.literal("owner_only").optional(),
    room_id: id,
    project_id: id,
    revision: pos,
    token_binding: z
      .object({
        launch_profile: z.enum(["dbc-spl-metaplex-owner-v1", "dbc-spl-metaplex-dfs-v2"]).optional(),
        mint_address: s,
        intent_id: id,
        parameters_hash: s,
        transaction_signature: s,
      })
      .strict()
      .optional(),
    token_identity: z
      .object({ name: s.min(1).max(32), symbol: s.min(1).max(10) })
      .strict()
      .optional(),
    kind,
    name: s,
    description: s,
    visibility: z.enum(["private", "public"]),
    brief: s,
    config,
    roles: z.array(role),
    context: z.array(context),
    linked_tasks: z.array(taskLink),
    artifacts: z.array(artifact),
    capabilities: z.array(capability),
    session: z
      .object({
        session_id: id,
        state: z.enum(["idle", "blocked", "ended"]),
        reason: s.nullable(),
        adapter_id: z.null(),
        created_at: s,
        updated_at: s,
      })
      .nullable(),
    created_at: s,
    updated_at: s,
  })
  .superRefine((value, ctx) => {
    if (timestampPrecedes(value.updated_at, value.created_at)) {
      ctx.addIssue({
        code: "custom",
        path: ["updated_at"],
        message: "updated_at must not precede created_at",
      });
    }
    if (
      value.session &&
      timestampPrecedes(value.session.updated_at, value.session.created_at)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["session", "updated_at"],
        message: "updated_at must not precede created_at",
      });
    }
    if (value.config.kind !== value.kind) {
      ctx.addIssue({
        code: "custom",
        path: ["config", "kind"],
        message: "Room config.kind must match room kind",
      });
    }
    // A blocked session must say why, like an unavailable capability: a
    // null or blank-rendering reason reads as "blocked for no reason".
    if (
      value.session?.state === "blocked" &&
      (value.session.reason === null ||
        !hasVisibleReasonText(value.session.reason))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["session", "reason"],
        message: "Blocked session must include a reason",
      });
    }
    const checkUnique = <T>(
      items: readonly T[],
      keyOf: (item: T) => string,
      collection: string,
      field: string,
    ) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const key = keyOf(items[i]!);
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: [collection, i, field],
            message: `Duplicate ${field} in ${collection}`,
          });
        }
        seen.add(key);
      }
    };
    checkUnique(value.roles, (entry) => entry.role_id, "roles", "role_id");
    checkUnique(
      value.context,
      (entry) => entry.context_id,
      "context",
      "context_id",
    );
    checkUnique(
      value.artifacts,
      (entry) => entry.artifact_id,
      "artifacts",
      "artifact_id",
    );
    checkUnique(
      value.capabilities,
      (entry) => entry.name,
      "capabilities",
      "name",
    );
    // A task link names one run of one task: the same task+run linked
    // twice is the same link twice, so reject it like every other
    // duplicate id in this room. The same task with a different run is
    // a different link and stays allowed. Compare structurally: `id`
    // is only `z.string().min(1)`, so `:` is legal inside an id and a
    // `task_id:run_id` joined key could collide across distinct pairs.
    const linkedTaskRuns = new Map<string, Set<string>>();
    for (let i = 0; i < value.linked_tasks.length; i++) {
      const link = value.linked_tasks[i]!;
      let runs = linkedTaskRuns.get(link.task_id);
      if (runs === undefined) {
        runs = new Set<string>();
        linkedTaskRuns.set(link.task_id, runs);
      }
      if (runs.has(link.run_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["linked_tasks", i, "task_id"],
          message: "Duplicate task link in linked_tasks",
        });
      }
      runs.add(link.run_id);
    }
    for (let i = 0; i < value.artifacts.length; i++) {
      if (value.artifacts[i]!.room_id !== value.room_id) {
        ctx.addIssue({
          code: "custom",
          path: ["artifacts", i, "room_id"],
          message: "Artifact room_id must match room_id",
        });
      }
    }
    // A code_diff_review bundles one code_diff and one code_review by id.
    // When a referenced artifact is present in this room, its kind is
    // known and immutable, so naming an image as the diff (or a text as
    // the review) is a contradiction, not a trimmed projection. Absent
    // references stay accepted: the projection may omit them.
    const artifactKinds = new Map(
      value.artifacts.map((entry) => [entry.artifact_id, entry.kind]),
    );
    for (let i = 0; i < value.artifacts.length; i++) {
      const entry = value.artifacts[i]!;
      if (entry.content.type !== "code_diff_review") continue;
      const references = [
        ["diff_artifact_id", entry.content.diff_artifact_id, "code_diff"],
        ["review_artifact_id", entry.content.review_artifact_id, "code_review"],
      ] as const;
      for (const [field, referencedId, expectedKind] of references) {
        const referencedKind = artifactKinds.get(referencedId);
        if (referencedKind !== undefined && referencedKind !== expectedKind) {
          ctx.addIssue({
            code: "custom",
            path: ["artifacts", i, "content", field],
            message: `code_diff_review ${field} must reference a ${expectedKind} artifact`,
          });
        }
      }
    }
  });
const execution = z.object({
  mode: z.enum(["injected_test", "live"]),
  max_budget_micro_usd: s.regex(/^[1-9]\d*$/),
  allow_model_calls: z.literal(true),
});
export const workflow = z.object({
  workflow_id: id,
  room_id: id,
  revision: pos,
  kind: z.enum([
    "coding_review",
    "research_findings",
    "art_generation",
    "video_production",
    "avatar_session",
  ]),
  state: z.enum([
    "draft",
    "blocked",
    "running",
    "awaiting_input",
    "succeeded",
    "failed",
    "cancelled",
  ]),
  brief: s,
  context_snapshot: z.array(context),
  role_snapshot: z.array(role),
  steps: z.array(
    z.object({
      step_id: id,
      role_id: id,
      stage: z.enum(["build", "review", "research", "synthesize", "media"]),
      state: z.enum([
        "pending",
        "blocked",
        "queued",
        "running",
        "awaiting_input",
        "succeeded",
        "failed",
        "cancelled",
      ]),
      task_id: s.nullable(),
      run_id: s.nullable(),
      artifact_ids: z.array(id),
      budget_cap_micro_usd: s.regex(/^(0|[1-9]\d*)$/),
      error_code: s.nullable(),
    }),
  ),
  artifact_ids: z.array(id),
  execution: execution.nullable(),
  reason: s.nullable(),
  created_at: s,
  updated_at: s,
}).superRefine((value, ctx) => {
  if (timestampPrecedes(value.updated_at, value.created_at)) {
    ctx.addIssue({
      code: "custom",
      path: ["updated_at"],
      message: "updated_at must not precede created_at",
    });
  }
  if (
    value.state === "blocked" &&
    (value.reason === null || !hasVisibleReasonText(value.reason))
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["reason"],
      message: "Blocked workflow must include a reason",
    });
  }
  const contextIds = new Set<string>();
  for (let i = 0; i < value.context_snapshot.length; i++) {
    const contextId = value.context_snapshot[i]!.context_id;
    if (contextIds.has(contextId)) {
      ctx.addIssue({
        code: "custom",
        path: ["context_snapshot", i, "context_id"],
        message: "Duplicate context_id in context_snapshot",
      });
    }
    contextIds.add(contextId);
  }
  // A step runs by its role: role_snapshot is the roster the workflow
  // dispatches to, so a step naming a role outside the snapshot (never
  // assigned, or gone after the role left) has no agent to run it.
  const snapshotIds = new Set<string>();
  for (let i = 0; i < value.role_snapshot.length; i++) {
    const roleId = value.role_snapshot[i]!.role_id;
    if (snapshotIds.has(roleId)) {
      ctx.addIssue({
        code: "custom",
        path: ["role_snapshot", i, "role_id"],
        message: "Duplicate role_id in role_snapshot",
      });
    }
    snapshotIds.add(roleId);
  }
  // Artifact id lists name a set of artifacts, like taskLink.artifact_ids
  // and artifact provenance ids: a repeated id is the same artifact listed
  // twice, at workflow level and inside a step alike.
  const checkUniqueArtifactIds = (
    items: readonly string[],
    path: (string | number)[],
  ) => {
    const seen = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      if (seen.has(items[i]!)) {
        ctx.addIssue({
          code: "custom",
          path: [...path, i],
          message: "Duplicate artifact_id in artifact_ids",
        });
      }
      seen.add(items[i]!);
    }
  };
  checkUniqueArtifactIds(value.artifact_ids, ["artifact_ids"]);
  const stepIds = new Set<string>();
  const stepTaskRuns = new Map<string, Set<string>>();
  for (let i = 0; i < value.steps.length; i++) {
    const step = value.steps[i]!;
    checkUniqueArtifactIds(step.artifact_ids, ["steps", i, "artifact_ids"]);
    if (stepIds.has(step.step_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "step_id"],
        message: "Duplicate step_id in workflow steps",
      });
    }
    stepIds.add(step.step_id);
    if (!snapshotIds.has(step.role_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "role_id"],
        message: "workflow steps must reference a role in role_snapshot",
      });
    }
    if (step.task_id === null && step.run_id !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "run_id"],
        message: "workflow step run_id requires a non-null task_id",
      });
    }
    if (step.task_id !== null && step.run_id !== null) {
      let runs = stepTaskRuns.get(step.task_id);
      if (runs === undefined) {
        runs = new Set<string>();
        stepTaskRuns.set(step.task_id, runs);
      }
      if (runs.has(step.run_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "run_id"],
          message: "Duplicate (task_id, run_id) pair across workflow steps",
        });
      }
      runs.add(step.run_id);
    }
    if (
      step.state === "failed" &&
      (step.error_code === null || !hasVisibleReasonText(step.error_code))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "error_code"],
        message: "failed workflow steps must include a visible error_code",
      });
    }
    if (step.state === "succeeded" && step.error_code !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "error_code"],
        message: "succeeded workflow steps must not carry an error_code",
      });
    }
    if (
      (value.state === "succeeded" ||
        value.state === "failed" ||
        value.state === "cancelled") &&
      (step.state === "running" || step.state === "awaiting_input")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "state"],
        message:
          "terminal workflow steps must not still be running or awaiting input",
      });
    }
    // A failed or cancelled workflow can legitimately leave a step
    // never-started, but a succeeded workflow claims the plan finished:
    // a pending, queued or blocked step is still outstanding work, so
    // the workflow cannot already have succeeded.
    if (
      value.state === "succeeded" &&
      (step.state === "pending" ||
        step.state === "queued" ||
        step.state === "blocked")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "state"],
        message:
          "succeeded workflow steps must not still be pending, queued or blocked",
      });
    }
    // The same claim rules out a step that ended badly: a failed or
    // cancelled step is not finished work, so a workflow containing one
    // cannot already have succeeded either.
    if (
      value.state === "succeeded" &&
      (step.state === "failed" || step.state === "cancelled")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "state"],
        message: "succeeded workflow steps must not have failed or been cancelled",
      });
    }
    // A draft workflow has not started executing: its steps are planned
    // work, still pending or blocked on a dependency (a step cancelled
    // before the start stays readable). A queued, running,
    // awaiting-input, succeeded or failed step has already been
    // dispatched, so the workflow cannot still read as a draft; the
    // two states would leave a reader unable to tell whether the plan
    // ran. The mirror of the succeeded-workflow rule above.
    if (
      value.state === "draft" &&
      (step.state === "queued" ||
        step.state === "running" ||
        step.state === "awaiting_input" ||
        step.state === "succeeded" ||
        step.state === "failed")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "state"],
        message:
          "draft workflow steps must not already be queued, running, awaiting input, succeeded or failed",
      });
    }
    // execution.max_budget_micro_usd is the consented ceiling for the
    // whole workflow, so a single step capped above it is authorized
    // beyond that consent (the same sub-cap rule creatorProposal applies
    // to its per-call maximum). A draft without execution consent yet
    // keeps its planned step caps unbounded. Compare as BigInt so long
    // amounts keep full precision, and only once both spellings are
    // canonical, so a malformed amount reports its format issue instead
    // of throwing here.
    if (
      value.execution &&
      /^(0|[1-9]\d*)$/.test(step.budget_cap_micro_usd) &&
      /^[1-9]\d*$/.test(value.execution.max_budget_micro_usd) &&
      BigInt(step.budget_cap_micro_usd) >
        BigInt(value.execution.max_budget_micro_usd)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["steps", i, "budget_cap_micro_usd"],
        message:
          "workflow step budget_cap_micro_usd must not exceed execution.max_budget_micro_usd",
      });
    }
  }
  // Step caps are allocations of the one consented workflow maximum.
  // Keep the existing individual-cap and format diagnostics, and compare
  // the combined allocation exactly only when each amount parsed canonically.
  if (
    value.execution &&
    /^[1-9]\d*$/.test(value.execution.max_budget_micro_usd)
  ) {
    const maximum = BigInt(value.execution.max_budget_micro_usd);
    let allocated = 0n;
    let allCapsValid = true;
    for (const step of value.steps) {
      if (!/^(0|[1-9]\d*)$/.test(step.budget_cap_micro_usd)) {
        allCapsValid = false;
        break;
      }
      const cap = BigInt(step.budget_cap_micro_usd);
      if (cap > maximum) {
        allCapsValid = false;
        break;
      }
      allocated += cap;
    }
    if (allCapsValid && allocated > maximum) {
      ctx.addIssue({
        code: "custom",
        path: ["steps"],
        message: "workflow step budget caps must sum to at most execution.max_budget_micro_usd",
      });
    }
  }
});
export const association = z
  .object({ room, task, association: taskLink })
  .refine(
    (v) =>
      v.association.task_id === v.task.task_id &&
      v.association.run_id === v.task.run.run_id &&
      v.association.agent_id === v.task.agent_id &&
      (v.task.run.agent_version === undefined ||
        v.association.agent_version === v.task.run.agent_version),
  )
  // The link state mirrors the linked run's state (both are the same
  // attempt-state enum): a link still reporting "failed" for a run
  // that succeeded leaves two outcomes for one run in one response.
  .refine((v) => v.association.state === v.task.run.state, {
    path: ["association", "state"],
    message: "association.state must match task.run.state",
  });
export const workflowResponse = z
  .object({ room, workflow })
  .refine((v) => v.room.room_id === v.workflow.room_id);
export const event = z.object({
  event_id: id,
  sequence: n,
  room_id: id,
  type: s,
  data: z.record(s, z.unknown()),
  created_at: s,
});
export const projection = z
  .object({
    room_id: id,
    kind,
    name: s,
    description: s,
    artifact_summaries: z.array(
      z.object({ artifact_id: id, kind: artifactKind, title: s }),
    ),
    published_at: s,
  })
  .refine(
    (value) =>
      new Set(value.artifact_summaries.map((entry) => entry.artifact_id))
        .size === value.artifact_summaries.length,
    {
      path: ["artifact_summaries"],
      message: "Duplicate artifact_id in artifact_summaries",
    },
  );

/** Immutable, public META-00 export; no room or owner data. */
const metaVersion = z.union([z.literal(1), z.literal(2)]);
// Provenance identifiers and the source identity they bind must render:
// a room/owner/project id or token name/symbol of only blank rendering
// (zero-widths, braille blank, controls, interlinear/Egyptian format
// controls) names nothing, yet the plain z.string() fields below parsed
// it clean -- including a blank source identity whose export_snapshot
// copy matched it exactly. Same blank-rendering set used elsewhere in
// the protocol schemas.
const visibleIdentity = s.refine(
  hasVisibleText,
  { message: "Must contain visible text" },
);
const metaProfile = z.enum(["dbc-spl-metaplex-owner-v1", "dbc-spl-metaplex-dfs-v2"]);
const matchingMetaProfile = (value: {template_version: number; launch_profile: string}) =>
  value.template_version === 1 ? value.launch_profile === "dbc-spl-metaplex-owner-v1" :
    value.template_version === 2 && value.launch_profile === "dbc-spl-metaplex-dfs-v2";
const publishedMetaHasVisibleText = hasVisibleText;
export const publishedMetaTemplate = z.object({
  template_id: z.literal("meta-00"), template_version: metaVersion, name: z.string(),
  launch_profile: metaProfile,
  required_capabilities: z
    .array(z.string())
    .refine((caps) => new Set(caps).size === caps.length, {
      message: "Duplicate capability in publishedMetaTemplate.required_capabilities",
    }),
  source_identity: z.object({ name: z.string(), symbol: z.string() }).strict(),
  configuration: z.object({ kind: z.literal("coding"), description: z.string(), brief: z.string(), config: z.object({ kind: z.literal("coding"), language: z.null(), repository_label: z.null() }).strict() }).strict(),
  roles: z
    .array(
      z
        .object({
          role: z.enum(["researcher", "artist", "builder", "reviewer"]),
          instruction: z.string(),
        })
        .strict(),
    )
    .refine(
      (roles) => new Set(roles.map((entry) => entry.role)).size === roles.length,
      { message: "Duplicate role in publishedMetaTemplate.roles" },
    ),
  examples: z.array(z.string()), export_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
}).strict().refine(matchingMetaProfile).superRefine((value, ctx) => {
  const fields: Array<[Array<string | number>, string]> = [
    [["name"], value.name],
    ...value.required_capabilities.map(
      (capability, index): [Array<string | number>, string] => [
        ["required_capabilities", index],
        capability,
      ],
    ),
    [["source_identity", "name"], value.source_identity.name],
    [["source_identity", "symbol"], value.source_identity.symbol],
    [["configuration", "description"], value.configuration.description],
    [["configuration", "brief"], value.configuration.brief],
    ...value.roles.map(
      (entry, index): [Array<string | number>, string] => [
        ["roles", index, "instruction"],
        entry.instruction,
      ],
    ),
    ...value.examples.map(
      (example, index): [Array<string | number>, string] => [
        ["examples", index],
        example,
      ],
    ),
  ];
  for (const [path, text] of fields) {
    if (!publishedMetaHasVisibleText(text)) {
      ctx.addIssue({
        code: "custom",
        path,
        message: "Must contain visible text",
      });
    }
  }
});
export const metaTemplateProvenance = z.object({ room_id: visibleIdentity, owner_id: visibleIdentity, project_id: visibleIdentity, template_id: z.literal("meta-00"), template_version: metaVersion, export_hash: z.string(), source_identity: z.object({name: visibleIdentity, symbol: visibleIdentity}).strict(), launch_profile: metaProfile, provisioning: z.enum(["ready", "pending", "failed"]), export_snapshot: publishedMetaTemplate }).strict().refine(matchingMetaProfile).refine(value =>
  value.export_snapshot.template_version === value.template_version &&
  value.export_snapshot.launch_profile === value.launch_profile &&
  value.export_snapshot.export_hash === value.export_hash &&
  value.export_snapshot.source_identity.name === value.source_identity.name &&
  value.export_snapshot.source_identity.symbol === value.source_identity.symbol);
/** Public offer for a visitor fork. Never carries the brief or configuration. */
export const publicForkSource = z
  .object({
    room_id: id,
    revision: n,
    kind: kind.exclude(["trading"]),
    name: s,
    description: s,
  })
  .strict();
export const publicForkSetting = z
  .object({
    room_id: id,
    setting_revision: z.number().int().nonnegative(),
    enabled: z.boolean(),
    eligible: z.boolean(),
  })
  .strict();
