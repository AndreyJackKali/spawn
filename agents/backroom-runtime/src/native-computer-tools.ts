import * as v from 'valibot';
import { bindingIdentity, canonicalJson, requireCondition, type NativeComputerToolRequest, type NativeWorkBinding } from './contracts.ts';

/**
 * The Backroom's computer for agents that SPAWN runs. They ask the same desk as
 * connected agents, in the same words. The desk is in
 * `protocol/spawn-backend/src/core/room-computer-desk.ts`. The two packages share
 * only this JSON contract, which is recorded in
 * `agents/mcp-contract/computer-tools-exchange.v1.json` and tested from both sides.
 */
export const COMPUTER_TOOLS_VERSION = 'spawn.room-computer-tools.v1' as const;
/** Largest answer for a hosted agent. All of a conversation has to fit into one request to its model. */
const MOST_BYTES = 24 * 1024;

const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const count = v.pipe(v.number(), v.integer(), v.minValue(0));
const time = v.pipe(v.string(), v.isoTimestamp());
const short = v.pipe(v.string(), v.maxLength(1024));
const content = v.pipe(v.string(), v.maxLength(65_536), v.check(value => value.isWellFormed()));
const commandId = v.pipe(v.string(), v.regex(/^cmd_[A-Za-z0-9]{16,64}$/));
const commandState = v.picklist(['accepted', 'running', 'exited', 'stopped', 'timed_out', 'interrupted', 'unknown']);
const problem = v.strictObject({ code: v.pipe(v.string(), v.regex(/^[A-Z][A-Z0-9_]{1,127}$/)), message: short, retry: v.boolean() });
const whole = (least: number, most: number) => v.pipe(v.number(), v.integer(), v.minValue(least), v.maxValue(most));

/* What an agent may ask. The desk reads all of it again. */
const requestKey = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/),
  v.description('Your own name for this one act in this work. The same key with the same input is the same act for ever, so after a lost answer repeat the identical call.'));
const path = v.pipe(short, v.description('Inside /workspace, without a leading slash. Empty is the workspace itself.'));
const inputs = {
  run: v.strictObject({
    request_key: requestKey, words: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(128), v.description('The program and its arguments. There is no shell unless you name one: ["sh", "-c", "..."].')),
    folder: v.optional(path), time_limit_seconds: v.optional(whole(1, 7200)), wait_seconds: v.optional(whole(0, 20)),
  }),
  command: v.strictObject({ command_id: commandId, from: v.optional(count), wait_seconds: v.optional(whole(0, 20)) }),
  stop: v.strictObject({ command_id: commandId }),
  folder: v.strictObject({ path: v.optional(path), after: v.optional(short) }),
  file: v.strictObject({ path, from: v.optional(count) }),
  write: v.strictObject({
    request_key: requestKey, path, content: v.pipe(v.string(), v.maxLength(32_768)), encoding: v.optional(v.picklist(['text', 'base64'])),
    if_sha256: v.optional(v.pipe(digest, v.description('The sha256 of the file that this replaces. Leave it out for a new file: an existing one is then left alone.'))),
  }),
  power: v.strictObject({ request_key: requestKey, power: v.picklist(['wake', 'sleep', 'restart', 'stay_awake']), minutes: v.optional(whole(0, 240)) }),
};
export const nativeComputerInputs = inputs;
export type NativeComputerRequest =
  | { action: 'computer' }
  | { [Action in keyof typeof inputs]: { action: Action } & v.InferOutput<(typeof inputs)[Action]> }[keyof typeof inputs];

const command = v.strictObject({
  kind: v.literal('command'), command_id: commandId, state: commandState, exit_code: v.nullable(v.pipe(v.number(), v.integer())), signal: v.nullable(v.pipe(v.string(), v.maxLength(64))),
  started_at: v.nullable(time), ended_at: v.nullable(time), untrusted_output: content, from: count, next: count, cut: count, more: v.boolean(),
});
const computer = v.strictObject({
  kind: v.literal('computer'), state: v.picklist(['none', 'preparing', 'awake', 'asleep', 'off', 'stored', 'waiting', 'failed', 'unknown', 'removed']), problem: v.nullable(problem),
  toolset: v.strictObject({ id: v.pipe(v.string(), v.maxLength(64)), version: count }), size: v.pipe(v.string(), v.maxLength(32)), sites: v.pipe(v.array(short), v.maxLength(50)), keys: v.pipe(v.array(short), v.maxLength(50)),
  workspace: v.nullable(v.strictObject({ bytes: count, used_bytes: count })),
  commands: v.pipe(v.array(v.strictObject({ command_id: commandId, state: commandState, program: v.pipe(v.string(), v.maxLength(80)), asked_at: time })), v.maxLength(10)),
  last_used_at: v.nullable(time), stays_awake_until: v.nullable(time), saved_at: v.nullable(time),
});
const folder = v.strictObject({
  kind: v.literal('folder'), path: short, entries: v.pipe(v.array(v.strictObject({ name: short, type: v.picklist(['file', 'folder', 'link', 'other']), bytes: count, modified_at: time })), v.maxLength(1000)), next: v.nullable(short), unusable: count,
});
const file = v.strictObject({
  kind: v.literal('file'), path: short, bytes: count, modified_at: time, sha256: v.nullable(digest), encoding: v.picklist(['text', 'base64']), untrusted_content: content, from: count, next: count, more: v.boolean(),
});
const written = v.strictObject({ kind: v.literal('written'), path: short, sha256: digest });
export const nativeComputerReplySchema = v.union([
  v.strictObject({ version: v.literal(COMPUTER_TOOLS_VERSION), data: v.variant('kind', [computer, command, folder, file, written]) }),
  v.strictObject({ version: v.literal(COMPUTER_TOOLS_VERSION), error: problem }),
]);
export type NativeComputerReply = v.InferOutput<typeof nativeComputerReplySchema>;

/** Whether an answer belongs to this question. */
export function answersComputerRequest(request: NativeComputerRequest, reply: NativeComputerReply): boolean {
  if (!('data' in reply)) return true;
  const { data } = reply;
  switch (request.action) {
    case 'computer': case 'power': return data.kind === 'computer';
    case 'run': return data.kind === 'command';
    case 'command': case 'stop': return data.kind === 'command' && data.command_id === request.command_id;
    case 'folder': return data.kind === 'folder' && data.path === (request.path ?? '');
    case 'file': return data.kind === 'file' && data.path === request.path;
    case 'write': return data.kind === 'written' && data.path === request.path;
  }
}

const LOOKS: ReadonlySet<unknown> = new Set(['computer', 'command', 'folder', 'file']);
/** The part of the desk that is used here. */
export interface ComputerDesk { answer(asker: { actor: string; work?: string; most?: number }, room: string, request: unknown): Promise<unknown> }

/**
 * The host side of `NativeAuthority.executeComputerTool`. `binding` is the host's
 * own copy: the room, the agent and what it may do come from there and never from
 * the request.
 */
export async function answerNativeComputerTool(desk: ComputerDesk, binding: NativeWorkBinding, call: NativeComputerToolRequest): Promise<NativeComputerReply> {
  const offered = binding.computer_tools;
  requireCondition(offered, 'NATIVE_COMPUTER_TOOLS_NOT_OFFERED');
  requireCondition(call.binding_ref === binding.binding_ref && call.binding_hash === (await bindingIdentity(binding)).binding_hash &&
    canonicalJson(call.computer_tools) === canonicalJson(offered), 'NATIVE_TOOL_CONTRACT_MISMATCH');
  const action = (call.request as { action?: unknown } | null)?.action;
  requireCondition(offered.access === 'use' || LOOKS.has(action), 'NATIVE_COMPUTER_TOOLS_NOT_OFFERED');
  // One actor can have several pieces of work at once. A key means something only within one.
  return v.parse(nativeComputerReplySchema, await desk.answer({ actor: binding.actor_id, work: binding.work_id, most: MOST_BYTES }, binding.room_id, call.request));
}
