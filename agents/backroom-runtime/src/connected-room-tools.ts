import * as v from 'valibot';
import { MonidAdmissionError, type MonidPrincipal } from './monid-admission.ts';
import { RoomToolError, roomToolRunSchema, type MonidRoomTools, type RoomToolResult } from './monid-room-tools.ts';

/**
 * The host side of the `spawn_*_room_tool*` MCP tools (Monid program M10, Spawn
 * issue #1132). The registrar is `protocol/spawn-backend/src/external-work/room-tools-mcp.ts`.
 * The two packages share only this JSON contract, which is recorded in
 * `agents/mcp-contract/room-tools-exchange.v1.json` and tested from both sides.
 */
export const CONNECTED_ROOM_TOOLS_VERSION = 'spawn.room-tools-mcp.v1' as const;
export const CONNECTED_ROOM_TOOLS_PAGE = 20;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const target = { contract_version: v.literal(CONNECTED_ROOM_TOOLS_VERSION), room_id: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,128}$/)), stage_id: identifier };
const commandSchema = v.variant('action', [
  v.strictObject({ ...target, action: v.literal('list'), after: v.optional(identifier), limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(CONNECTED_ROOM_TOOLS_PAGE))) }),
  v.strictObject({ ...target, action: v.literal('inspect'), option_id: identifier }),
  v.strictObject({ ...target, action: v.literal('run'), workflow_revision: digest, ...roomToolRunSchema.entries }),
  v.strictObject({ ...target, action: v.literal('read'), operation_ref: identifier }),
  v.strictObject({ ...target, action: v.literal('stop'), operation_ref: identifier }),
]);

/** The authenticated installation, as the host's session gives it. Never from the command. */
export interface ConnectedInstallation {
  owner_id: string; bot_id: string; installation_id: string; scopes: readonly string[];
  room_ids: readonly string[]; room_access?: 'selected' | 'all_owned'; expires_at_ms: number;
}
export interface ConnectedRoomToolPorts {
  tools: Pick<MonidRoomTools, 'handle' | 'operations'>;
  /** The live workflow revision of a stage, or null when it is not there. */
  workflowRevision(ownerId: string, roomId: string, stageId: string): Promise<string | null>;
  now?: () => number;
}
export type ConnectedRoomToolReply =
  | { version: typeof CONNECTED_ROOM_TOOLS_VERSION; data: Record<string, unknown> }
  | { version: typeof CONNECTED_ROOM_TOOLS_VERSION; error: { code: string; supported_versions?: string[] } };

export async function answerConnectedRoomTool(ports: ConnectedRoomToolPorts, installation: ConnectedInstallation, raw: unknown): Promise<ConnectedRoomToolReply> {
  try {
    const asked = (raw as { contract_version?: unknown } | null)?.contract_version;
    if (asked !== CONNECTED_ROOM_TOOLS_VERSION) {
      return { version: CONNECTED_ROOM_TOOLS_VERSION, error: { code: 'ROOM_TOOLS_VERSION_UNSUPPORTED', supported_versions: [CONNECTED_ROOM_TOOLS_VERSION] } };
    }
    return { version: CONNECTED_ROOM_TOOLS_VERSION, data: await answer(ports, installation, raw) };
  } catch (error) {
    // A known refusal keeps its code. Anything else could carry host details.
    const code = error instanceof RoomToolError || error instanceof MonidAdmissionError ? error.code : 'ROOM_TOOLS_FAILED';
    return { version: CONNECTED_ROOM_TOOLS_VERSION, error: { code } };
  }
}

async function answer({ tools, workflowRevision, now = Date.now }: ConnectedRoomToolPorts, installation: ConnectedInstallation, raw: unknown): Promise<Record<string, unknown>> {
  const parsed = v.safeParse(commandSchema, raw);
  if (!parsed.success) throw new RoomToolError('ROOM_TOOL_REQUEST_INVALID');
  const command = parsed.output;
  // Asked again here, so that a mistake in the MCP layer is not enough.
  const spends = command.action === 'run' || command.action === 'stop';
  if (installation.expires_at_ms <= now() || !installation.scopes.includes('rooms:read_selected') || (spends && !installation.scopes.includes('rooms:use_tools'))) {
    throw new RoomToolError('ROOM_TOOLS_SCOPE_REQUIRED');
  }
  if (installation.room_access !== 'all_owned' && !installation.room_ids.includes(command.room_id)) throw new RoomToolError('ROOM_NOT_SELECTED');
  const principal: MonidPrincipal = { entry: 'connected-agent', ownerId: installation.owner_id, actorId: installation.bot_id, installationId: installation.installation_id };
  // A run already made is found by its room and stage, also after the workflow moved on.
  const at = { roomId: command.room_id, stageId: command.stage_id, workflowRevision: command.action === 'run' ? command.workflow_revision : '' };
  if (command.action === 'run') return tools.handle(principal, at, { action: 'run', option_id: command.option_id, input: command.input, rationale: command.rationale });
  if (command.action === 'read') return tools.handle(principal, at, { action: 'read', operation_ref: command.operation_ref, observe_only: true });
  if (command.action === 'stop') return tools.handle(principal, at, { action: 'stop', operation_ref: command.operation_ref });

  const current = await workflowRevision(installation.owner_id, command.room_id, command.stage_id);
  if (current === null) throw new RoomToolError('ROOM_STAGE_NOT_HELD');
  const place = { ...at, workflowRevision: current };
  const found = await tools.handle(principal, place, { action: 'options' });
  if (found.kind !== 'options') return found;
  const { options, kind: _, ...about } = found;
  // Schemas are read one at a time, so a list never fills an agent's context.
  const brief = ({ input_schema: _schema, ...option }: Extract<RoomToolResult, { kind: 'options' }>['options'][number]) => option;
  if (command.action === 'inspect') {
    const option = options.find((item) => item.option_id === command.option_id);
    if (option === undefined) throw new RoomToolError('ROOM_TOOL_NOT_FOUND');
    return { version: about.version, mode: about.mode, kind: 'option', workflow_revision: current, output_contract: about.output_contract, acceptance: about.acceptance, option: brief(option), input_schema: option.input_schema ?? null };
  }
  const sorted = [...options].sort((a, b) => a.option_id < b.option_id ? -1 : 1);
  const from = command.after === undefined ? 0 : sorted.findIndex((item) => item.option_id === command.after) + 1;
  if (command.after !== undefined && from === 0) throw new RoomToolError('ROOM_TOOL_PAGE_CHANGED');
  const page = sorted.slice(from, from + (command.limit ?? CONNECTED_ROOM_TOOLS_PAGE));
  return {
    ...about, kind: 'page', workflow_revision: current, options: page.map(brief), next_after: from + page.length < sorted.length ? page.at(-1)!.option_id : null,
    runs: command.after === undefined ? await tools.operations(principal, place) : [],
  };
}
