import { z } from "zod";
import type { DiscoveryWorkspace } from "../../../src/api/discoveryWorkspace";
import { discoveryDefinitionVersion, getDiscoveryRoom } from "../../../src/features/backrooms/discovery/catalog";
import { assert, hasVisibleLabel, hasVisibleText, hash } from "../common";
import type { RoomRoleName, RoomWorkspace } from "../room-contracts";
import type { AgentProfile } from "../contracts";
import type { PlatformSeedWorkspacePort as WorkspaceStore, PlatformSeedRoomPort as RoomStore } from "./platform-room-seed-ports";

const identity = z.string().min(1).max(160);
const create = z
  .object({
    discovery: z
      .object({
        id: identity,
        version: z.literal(discoveryDefinitionVersion),
        definition_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      })
      .strict(),
    name: z.string().refine(hasVisibleLabel),
    description: z.string().refine(hasVisibleLabel),
    brief: z.string().refine(hasVisibleLabel),
  })
  .strict();
export function provisionDiscoveryRoom(
  store: WorkspaceStore,
  rooms: RoomStore,
  body: unknown,
) {
  const parsed = create.safeParse(body);
  assert(parsed.success, "INVALID_DISCOVERY_ROOM", 422);
  const input = parsed.data;
  const definition = getDiscoveryRoom(input.discovery.id);
  assert(definition, "DISCOVERY_TEMPLATE_NOT_FOUND", 404);
  const definitionHash = hash(definition);
  assert(
    input.discovery.definition_hash === definitionHash,
    "DISCOVERY_TEMPLATE_CHANGED",
    409,
  );
  return rooms.atomic(() => {
    rooms.assertDiscoveryScope(store);
    const room = rooms.create({
      kind: definition.workspaceKind,
      name: input.name,
      description: input.description,
      brief: input.brief,
      visibility: "private",
    });
    return enrollDiscoveryDefinition(store, rooms, room, definition);
  });
}

/** Only a verified public definition can populate a newly created room.
 * Every software resident is provisioned afresh under the destination. */
export function enrollDiscoveryDefinition(
  store: WorkspaceStore,
  rooms: RoomStore,
  room: RoomWorkspace,
  definition: NonNullable<ReturnType<typeof getDiscoveryRoom>>,
) {
  installDiscoveryDefinition(store, rooms, room, definition);
  return rooms.enrollPrivate(room.room_id, store);
}

export function installDiscoveryDefinition(
  store: WorkspaceStore,
  rooms: RoomStore,
  room: RoomWorkspace,
  definition: NonNullable<ReturnType<typeof getDiscoveryRoom>>,
) {
  const definitionHash = hash(definition);
  const state: DiscoveryWorkspace = {
    templateId: definition.id,
    definitionVersion: discoveryDefinitionVersion,
    definitionHash,
    capability: definition.capability,
    method: definition.method,
    requestedCapabilities: [...definition.nativeCapabilities],
    requiredTools: definition.requirements,
    output: definition.output,
    acceptance: definition.acceptance,
    exchanges: definition.exchanges.map((edge) => ({
      target: edge.target,
      description: edge.description,
    })),
    agentRoles: definition.residents.map((resident) => ({
      id: resident.id,
      name: resident.name,
      instruction: resident.instruction,
      kind: resident.kind,
      agentId: null,
      agentVersion: null,
    })),
    steps: definition.workflow.map((stage, index) => ({
      id: stage.id,
      roleId: stage.roleId,
      action: stage.action,
      ...(stage.manualEvidence ? { manualEvidence: stage.manualEvidence } : {}),
      inputStepIds: [
        ...(stage.inputStepIds ??
          (index ? [definition.workflow[index - 1].id] : [])),
      ],
      taskIds: [],
      attemptInputs: [],
      accepted: null,
    })),
  };
  return installDiscovery(
    store,
    rooms,
    room,
    state,
    new Map(definition.residents.map((role) => [role.id, role.nativeRole])),
  );
}

export function discoveryRoute(store: WorkspaceStore) {
  return store.routes.find(
    (value) =>
      value.provider === "openrouter" &&
      value.transport === "gateway" &&
      value.purpose === "generation" &&
      value.enabled &&
      // An explicitly unauthorized route is not usable for the residents
      // installDiscovery creates (modelUsable and executionRoute both
      // refuse authorized === false), so skip to a later authorized
      // route instead of provisioning onto this one. The field is
      // optional; an absent value keeps its existing meaning.
      value.authorized !== false &&
      value.configured &&
      value.available &&
      // An unpriced route cannot meter the residents installDiscovery
      // creates on it; every sibling route selector requires pricing, so
      // skip to a later priced route instead of provisioning onto this one.
      // Present-but-malformed pricing is still unpriced: a blank version or
      // a price the model schema's decimal grammar would refuse ("", "-5",
      // "abc") cannot meter anything either, so it must not stop the scan.
      typeof value.pricing_version === "string" &&
      hasVisibleText(value.pricing_version) &&
      typeof value.input_micro_usd_per_token === "string" &&
      /^\d+(\.\d+)?$/.test(value.input_micro_usd_per_token) &&
      typeof value.output_micro_usd_per_token === "string" &&
      /^\d+(\.\d+)?$/.test(value.output_micro_usd_per_token),
  );
}

function installDiscovery(
  store: WorkspaceStore,
  rooms: RoomStore,
  room: RoomWorkspace,
  state: DiscoveryWorkspace,
  nativeRoles: Map<string, RoomRoleName | undefined>,
) {
  const route = discoveryRoute(store);
  const roster: { agent: AgentProfile; nativeRole?: RoomRoleName }[] = [];
  for (const resident of state.agentRoles) {
    if (resident.kind === "human") continue;
    assert(route, "MODEL_UNAVAILABLE", 422);
    const agent = store.createAgent({
      name: state.templateId + " · " + resident.name,
      model_route_id: route.route_id,
      system_instructions: resident.instruction,
      backstory: "",
      visibility: "private",
    });
    resident.agentId = agent.agent_id;
    resident.agentVersion = agent.version;
    roster.push({ agent, nativeRole: nativeRoles.get(resident.id) });
  }
  return rooms.installDiscovery(room.room_id, room.revision, state, roster);
}
