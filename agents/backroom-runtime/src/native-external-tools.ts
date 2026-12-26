import * as v from 'valibot';
import { bindingIdentity, canonicalJson, requireCondition, type NativeExternalToolRequest, type NativeWorkBinding } from './contracts.ts';
import type { MonidPrincipal } from './monid-admission.ts';
import { roomToolRunSchema, type MonidRoomTools, type RoomToolRequest, type RoomToolResult } from './monid-room-tools.ts';

const reference = v.pipe(v.string(), v.maxLength(200));
const requestSchema = v.variant('action', [
  v.strictObject({ action: v.literal('options') }),
  v.strictObject({ action: v.literal('run'), ...roomToolRunSchema.entries }),
  v.strictObject({ action: v.literal('read'), operation_ref: reference }),
  v.strictObject({ action: v.literal('stop'), operation_ref: reference }),
]);

/**
 * The host side of `NativeAuthority.executeExternalTool`. `binding` is the host's
 * own copy, and `principal` is who the host says that work belongs to. Neither
 * comes from the agent's request.
 */
export async function answerNativeExternalTool(tools: Pick<MonidRoomTools, 'handle'>, binding: NativeWorkBinding, principal: MonidPrincipal, call: NativeExternalToolRequest): Promise<RoomToolResult> {
  const offered = binding.external_tools;
  requireCondition(offered, 'NATIVE_EXTERNAL_TOOLS_NOT_OFFERED');
  requireCondition(call.binding_ref === binding.binding_ref && call.binding_hash === (await bindingIdentity(binding)).binding_hash &&
    canonicalJson(call.external_tools) === canonicalJson(offered), 'NATIVE_TOOL_CONTRACT_MISMATCH');
  requireCondition(principal.entry === 'native' && principal.actorId === binding.actor_id, 'NATIVE_EXTERNAL_TOOLS_ACTOR_MISMATCH');
  const request = v.safeParse(requestSchema, call.request);
  requireCondition(request.success, 'ROOM_TOOL_REQUEST_INVALID');
  return tools.handle(principal, { roomId: binding.room_id, stageId: offered.stage_id, workflowRevision: offered.workflow_revision }, request.output as RoomToolRequest);
}
