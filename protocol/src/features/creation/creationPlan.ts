import { z } from "zod";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { RoomRoleName } from "../../api/roomTypes";
import { hasVisibleLabel } from "../../api/visibleText";
import { researchConfigForWrite } from "../../api/roomSchemas";
import { modelUsable, utf8Bytes } from "../agents/validation";
import {
  noSecrets as noKnownSecrets,
  parseStoredJson,
} from "../../../spawn-backend/src/common";
import type {
  ConfigurationExportGrant,
  CreationCatalogue,
  CreationDraft,
  CreationIssue,
  CreationPlan,
  CreationStep,
} from "./creationTypes";

// Conservative portable-package limits, not new server quotas or permissions.
export const CREATION_PACKAGE_MAX_BYTES = 262144;
// The backend's recognizable-secret fence itself, not a local copy: the
// copy this replaces only knew Bearer/sk-/private-key/api_key/access_token/
// password, so an unlabeled GitHub/Stripe/AWS/Slack token, a bare JWT, a
// client_secret/refresh_token label or a credential-bearing URL passed into
// an exported creation package even though common.ts refuses all of those.
// This is not a substitute for source export authorization and redaction.
const key = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,80}$/)
  .refine(noKnownSecrets);
// A reference names a model route, shot, lineage source or scope, so
// min(1) alone admits a value of only private-use/noncharacter or other
// blank-rendering code points, which renders as nothing and names no
// target; require a visible label like the other identifier schemas.
const ref = z.string().min(1).max(160).refine(noKnownSecrets).refine(hasVisibleLabel);
// A shot id is an identifier, not prose: padding around it names the
// same shot. Keeping the padding made "shot-1" and " shot-1 " two
// distinct shots in the duplicate check below, so one shot could be
// listed twice under spellings that read as the same id, and the
// padded spelling digested as a different draft. Trim before the
// bounds so a blank id is still refused and the 160 cap measures the
// id itself; unpadded drafts parse and digest byte-identically.
const shotId = z.string().trim().min(1).max(160).refine(noKnownSecrets).refine(hasVisibleLabel);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const text = (max: number) =>
  z
    .string()
    .refine((value) => utf8Bytes(value) <= max)
    .refine(noKnownSecrets);
const title = text(400)
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= 100);
const kind = z.enum([
  "coding",
  "research",
  "art",
  "video",
  "live_avatar",
  "trading",
]);
const role = z.enum([
  "builder",
  "reviewer",
  "researcher",
  "synthesizer",
  "artist",
  "director",
  "editor",
  "presenter",
]);
const config = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("trading"),
      mode: z.literal("paper"),
      preset: z.literal("index_allocation_v1"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("coding"),
      language: text(100).nullable(),
      repository_label: text(200).nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("research"),
      questions: z.array(text(2048).trim().min(1)).max(16),
      citation_policy: z.literal("provided_sources_only"),
    })
    .strict(),
  z.object({ kind: z.literal("art"), style_notes: text(8192) }).strict(),
  z
    .object({
      kind: z.literal("video"),
      storyboard: text(16384),
      shots: z
        .array(
          z
            .object({
              shot_id: shotId,
              description: text(4096),
              duration_seconds: z.number().min(0.1).max(600).nullable(),
            })
            .strict(),
        )
        .max(32)
        .refine(
          (shots) =>
            new Set(shots.map((shot) => shot.shot_id)).size === shots.length,
        ),
    })
    .strict(),
  z
    .object({
      kind: z.literal("live_avatar"),
      persona: text(8192),
      scene: text(8192),
      feed_mode: z.literal("text"),
    })
    .strict(),
]);
const agentInput = z
  .object({
    name: title,
    model_route_id: ref,
    system_instructions: text(8192).refine((value) => value.trim().length > 0),
    backstory: text(8192),
    visibility: z.literal("private"),
  })
  .strict();
const roomInput = z
  .object({
    kind,
    name: title,
    description: text(2048),
    visibility: z.literal("private"),
    brief: text(16384),
    config: config.optional(),
    token_identity: z
      .object({
        name: text(128).trim().min(1).max(32),
        symbol: text(40).trim().min(1).max(10),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      (!value.config || value.config.kind === value.kind) &&
      (value.kind !== "trading" || !!value.token_identity),
  );
const lineage = z
  .object({
    source_id: ref,
    source_version: positive,
    source_digest: digest,
    license: text(2048).trim().min(1),
    attribution: text(2048),
  })
  .strict();
const draftSchema = z
  .object({
    schema_version: z.literal("spawn.creation-draft.v1"),
    draft_id: key,
    revision: positive,
    agents: z.array(z.object({ key, input: agentInput }).strict()).max(50),
    rooms: z
      .array(
        z
          .object({
            key,
            input: roomInput,
            roles: z.array(z.object({ role, agent_key: key }).strict()).max(8),
          })
          .strict(),
      )
      .max(50),
    lineage: z.array(lineage).max(32),
  })
  .strict();
export const rolesByKind: Record<string, RoomRoleName[]> = {
  trading: ["researcher", "reviewer"],
  coding: ["builder", "reviewer"],
  research: ["researcher", "synthesizer"],
  art: ["artist"],
  video: ["director", "editor"],
  live_avatar: ["presenter"],
};
export class CreationValidationError extends Error {
  constructor(
    public code: string,
    public paths: string[] = [],
  ) {
    super(code);
    this.name = "CreationValidationError";
  }
}
function check(
  condition: unknown,
  code: string,
  paths: string[] = [],
): asserts condition {
  if (!condition) throw new CreationValidationError(code, paths);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.keys(value)
        .sort()
        .filter(
          (name) => (value as Record<string, unknown>)[name] !== undefined,
        )
        .map(
          (name) =>
            JSON.stringify(name) +
            ":" +
            canonical((value as Record<string, unknown>)[name]),
        )
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}
const hash = (value: unknown) =>
  bytesToHex(sha256(new TextEncoder().encode(canonical(value))));

/** Parses an inert config package; never accepts a raw AgentProfile/RoomWorkspace. */
export function parseCreationDraft(value: unknown): CreationDraft {
  const result = draftSchema.safeParse(value);
  if (!result.success)
    throw new CreationValidationError(
      "INVALID_CREATION_DRAFT",
      result.error.issues.map((issue) => issue.path.join(".")),
    );
  const draft = result.data;
  check(
    utf8Bytes(canonical(draft)) <= CREATION_PACKAGE_MAX_BYTES,
    "CREATION_PACKAGE_TOO_LARGE",
  );
  check(draft.agents.length + draft.rooms.length > 0, "EMPTY_CREATION_DRAFT");
  const agents = new Set(draft.agents.map((agent) => agent.key));
  check(
    agents.size === draft.agents.length &&
      new Set(draft.rooms.map((room) => room.key)).size === draft.rooms.length,
    "DUPLICATE_CREATION_KEY",
  );
  // Lineage is the ancestry chain forkCreationDraft appends to: one source
  // named twice (even with a different digest or license) is a cycle in
  // that chain and leaves which provenance applies ambiguous.
  check(
    new Set(draft.lineage.map((entry) => entry.source_id)).size ===
      draft.lineage.length,
    "DUPLICATE_CREATION_LINEAGE",
  );
  for (const room of draft.rooms) {
    const assigned = new Set<string>();
    const counts = new Map<string, number>();
    for (const assignment of room.roles) {
      check(agents.has(assignment.agent_key), "MISSING_AGENT_REFERENCE", [
        room.key,
      ]);
      check(
        rolesByKind[room.input.kind].includes(assignment.role),
        "ROOM_ROLE_UNSUPPORTED",
        [room.key],
      );
      check(
        !assigned.has(assignment.agent_key),
        "ROOM_ROLE_AGENT_ALREADY_ASSIGNED",
        [room.key],
      );
      assigned.add(assignment.agent_key);
      const count = (counts.get(assignment.role) ?? 0) + 1;
      check(
        count <= (assignment.role === "researcher" ? 2 : 1),
        "ROOM_ROLE_LIMIT_REACHED",
        [room.key],
      );
      counts.set(assignment.role, count);
    }
  }
  return draft;
}

/** Contains private config. Only an explicit owner-controlled export may persist it. */
export function exportCreationDraft(value: unknown): string {
  return canonical(parseCreationDraft(value));
}
export function importCreationDraft(json: string): CreationDraft {
  check(
    utf8Bytes(json) <= CREATION_PACKAGE_MAX_BYTES,
    "CREATION_PACKAGE_TOO_LARGE",
  );
  let value: unknown;
  try {
    value = parseStoredJson(json);
  } catch {
    throw new CreationValidationError("INVALID_CREATION_JSON");
  }
  return parseCreationDraft(value);
}
export function creationDraftDigest(value: unknown): string {
  return hash(parseCreationDraft(value));
}

/**
 * Selects from a previously sanitized export package. The grant is a trusted
 * caller input, NOT proof from imported JSON. Core must reauthorize at commit.
 * No asset/history/tool/financial/runtime payload is part of this format.
 */
export function forkCreationDraft(
  source: unknown,
  grant: ConfigurationExportGrant,
  destination: { draft_id: string; scope: string },
  selected: { agent_keys: string[]; room_keys: string[] },
): CreationDraft {
  const draft = parseCreationDraft(source);
  const target = z
    .object({ draft_id: key, scope: ref })
    .strict()
    .safeParse(destination);
  const selection = z
    .object({
      agent_keys: z.array(key).max(50),
      room_keys: z.array(key).max(50),
    })
    .strict()
    .safeParse(selected);
  check(target.success, "INVALID_FORK_DESTINATION");
  check(selection.success, "INVALID_FORK_SELECTION");
  const validatedGrant = lineage
    .extend({ destination_scope: ref })
    .strict()
    .safeParse(grant);
  check(validatedGrant.success, "EXPORT_GRANT_REQUIRED");
  const authority = validatedGrant.data;
  check(
    authority.destination_scope === destination.scope,
    "EXPORT_DESTINATION_MISMATCH",
  );
  check(
    authority.source_digest === creationDraftDigest(draft),
    "EXPORT_SOURCE_CHANGED",
  );
  check(destination.draft_id !== draft.draft_id, "FORK_ID_REUSED");
  const agentKeys = new Set(selected.agent_keys),
    roomKeys = new Set(selected.room_keys);
  check(
    agentKeys.size === selected.agent_keys.length &&
      roomKeys.size === selected.room_keys.length,
    "DUPLICATE_SELECTION",
  );
  check(
    [...agentKeys].every((id) =>
      draft.agents.some((agent) => agent.key === id),
    ) &&
      [...roomKeys].every((id) => draft.rooms.some((room) => room.key === id)),
    "UNKNOWN_SELECTION",
  );
  // The fork appends one lineage entry, and the draft schema caps lineage
  // at 32. A source already at the cap is a valid draft, so letting the
  // appended entry reach the re-parse below reports it as
  // INVALID_CREATION_DRAFT, blaming the source for a fork that simply has
  // no room to record its provenance. Name the cap like every other fork
  // failure above instead of dropping an attribution entry to make room.
  check(draft.lineage.length < 32, "FORK_LINEAGE_LIMIT_REACHED", ["lineage"]);
  const mapping = new Map<string, string>();
  const agents = draft.agents
    .filter((agent) => agentKeys.has(agent.key))
    .map((agent, index) => {
      const nextKey = `agent-${index + 1}`;
      mapping.set(agent.key, nextKey);
      const input = agent.input;
      return {
        key: nextKey,
        input: {
          name: input.name,
          model_route_id: input.model_route_id,
          system_instructions: input.system_instructions,
          backstory: input.backstory,
          visibility: "private" as const,
        },
      };
    });
  const rooms = draft.rooms
    .filter((room) => roomKeys.has(room.key))
    .map((room, index) => {
      const input = room.input;
      return {
        key: `room-${index + 1}`,
        input: {
          kind: input.kind,
          name: input.name,
          description: input.description,
          visibility: "private" as const,
          brief: input.brief,
          ...(input.config ? { config: input.config } : {}),
          // A trading room is only valid with its token identity (see
          // roomInput), so dropping it here made every trading fork fail
          // the re-parse below and silently lost it for other kinds.
          ...(input.token_identity
            ? { token_identity: input.token_identity }
            : {}),
        },
        roles: room.roles.map((assignment) => {
          const agent_key = mapping.get(assignment.agent_key);
          check(agent_key, "MISSING_SELECTED_AGENT", [room.key]);
          return { role: assignment.role, agent_key };
        }),
      };
    });
  return parseCreationDraft({
    schema_version: "spawn.creation-draft.v1",
    draft_id: destination.draft_id,
    revision: 1,
    agents,
    rooms,
    lineage: [
      ...draft.lineage,
      {
        source_id: authority.source_id,
        source_version: authority.source_version,
        source_digest: authority.source_digest,
        license: authority.license,
        attribution: authority.attribution,
      },
    ],
  });
}

/** Fresh catalogue reads are mandatory at actual commit/activation. */
export function inspectCreationDraft(
  value: unknown,
  catalogue: CreationCatalogue,
): CreationIssue[] {
  const draft = parseCreationDraft(value),
    issues: CreationIssue[] = [];
  for (const agent of draft.agents) {
    // Match on usability as well as identity, like validateAgent: a stale
    // duplicate route entry ahead of the usable one must not report the
    // route unavailable when a later entry satisfies every requirement.
    const usable = catalogue.models.some(
      (candidate) =>
        candidate.route_id === agent.input.model_route_id &&
        modelUsable(candidate) &&
        candidate.authorized === true &&
        !!candidate.pricing_version &&
        candidate.configured === true &&
        candidate.available === true,
    );
    if (!usable)
      issues.push({
        path: `agents.${agent.key}.model_route_id`,
        code: "MODEL_UNAVAILABLE",
        message: "Select an available, authorized and priced generation route.",
        blocks: "agent_creation",
      });
  }
  const required: Record<string, string[]> = {
    trading: ["trading.paper"],
    coding: ["text.generate", "coding.diff_review"],
    research: ["text.generate", "research.cited_findings"],
    art: ["art.image_generate"],
    video: ["video.render"],
    live_avatar: ["avatar.live_session"],
  };
  for (const room of draft.rooms) {
    for (const requiredRole of rolesByKind[room.input.kind]) {
      if (!room.roles.some((assignment) => assignment.role === requiredRole)) {
        issues.push({
          path: `rooms.${room.key}.roles.${requiredRole}`,
          code: "ROLE_REQUIRED",
          message: `Assign a ${requiredRole} before starting room work.`,
          blocks: "activation",
        });
      }
    }
    for (const name of required[room.input.kind]) {
      const capability = catalogue.room_capabilities.find(
        (candidate) => candidate.name === name,
      );
      if (!capability?.available || capability.execution_mode !== "live")
        issues.push({
          path: `rooms.${room.key}.${name}`,
          code: "CAPABILITY_UNAVAILABLE",
          message: `${name} is not qualified for live execution in this catalogue.`,
          blocks: "activation",
        });
    }
  }
  return issues;
}

/** Stable digest binds all plan content and authenticated caller scope. */
export function creationPlanDigest(
  plan: Omit<CreationPlan, "digest"> | CreationPlan,
): string {
  return hash({
    schema_version: plan.schema_version,
    scope: plan.scope,
    draft_id: plan.draft_id,
    revision: plan.revision,
    steps: plan.steps,
    lineage: plan.lineage,
    activation: plan.activation,
  });
}

/** Fresh reference requests add writer rules; retained packages and digests do not. */
export function freshCreationStepInputValid(step: CreationStep): boolean {
  // A plan is retained data, not proof the builder emitted it: its digest
  // can be recomputed over any steps. The builder only ever emits the
  // draft schema's agent/room inputs (private visibility, bounded text,
  // no known secrets, a config matching the room kind), so a fresh step
  // whose input that schema refuses was never builder-emitted and must
  // not be offered for dispatch. Already-attempted steps keep their
  // exact intent for recovery; nextCreationStep applies this only to a
  // never-attempted (pending) step.
  // The draft schema bounds names by length only, so a fresh step also
  // needs a name, instructions and token identity that render as text.
  if (step.kind === "agent")
    return (
      agentInput.safeParse(step.input).success &&
      hasVisibleLabel(step.input.name) &&
      hasVisibleLabel(step.input.system_instructions)
    );
  if (step.kind !== "room") return true;
  const token = step.input.token_identity;
  return roomInput.safeParse(step.input).success &&
    hasVisibleLabel(step.input.name) &&
    (!token || (hasVisibleLabel(token.name) && hasVisibleLabel(token.symbol))) &&
    (step.input.config?.kind !== "research" ||
      researchConfigForWrite.safeParse(step.input.config).success);
}

export function buildCreationPlan(value: unknown, scope: string): CreationPlan {
  const draft = parseCreationDraft(value);
  check(ref.safeParse(scope).success, "INVALID_CREATION_SCOPE");
  const steps: CreationStep[] = [];
  for (const agent of draft.agents)
    steps.push({
      step_id: `agent:${agent.key}`,
      kind: "agent",
      key: agent.key,
      depends_on: [],
      input: agent.input,
    });
  for (const room of draft.rooms) {
    const roomStep = `room:${room.key}`;
    steps.push({
      step_id: roomStep,
      kind: "room",
      key: room.key,
      depends_on: [],
      input: room.input,
    });
    let predecessor = roomStep;
    room.roles.forEach((assignment, index) => {
      const step_id = `role:${room.key}:${index + 1}`;
      steps.push({
        step_id,
        kind: "role",
        key: room.key,
        depends_on: [predecessor, `agent:${assignment.agent_key}`],
        room_key: room.key,
        agent_key: assignment.agent_key,
        role: assignment.role,
      });
      predecessor = step_id;
    });
  }
  for (const step of steps) {
    check(freshCreationStepInputValid(step), "INVALID_CREATION_DRAFT", [
      `rooms.${step.key}.input.config`,
    ]);
  }
  const plan: Omit<CreationPlan, "digest"> = {
    schema_version: "spawn.creation-plan.v1",
    scope,
    draft_id: draft.draft_id,
    revision: draft.revision,
    steps,
    lineage: draft.lineage,
    activation: "requires_separate_authorization",
  };
  return { ...plan, digest: creationPlanDigest(plan) };
}
