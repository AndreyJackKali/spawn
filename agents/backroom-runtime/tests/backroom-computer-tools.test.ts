import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as v from 'valibot';
import { bindingIdentity, computerToolsSchema, type NativeWorkBinding } from '../src/contracts.ts';
import { answerNativeComputerTool } from '../src/native-computer-tools.ts';

type Tool = { name: string; input: v.GenericSchema; run: (ctx: { data: unknown; toolCallId: string; step: unknown }) => Promise<{ output: Record<string, any> }> };
const state = { initialData: {} as Record<string, unknown>, tools: [] as Tool[], authority: {} as Record<string, unknown>, calls: [] as Array<Record<string, any>> };
(globalThis as Record<string, unknown>)['__spawnComputer'] = state;
registerHooks({ resolve(specifier, context, next) {
  const stub = (code: string) => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) });
  if (specifier === 'cloudflare:workers') return stub('export class WorkerEntrypoint {} export const env = { get NATIVE_WORK() { return globalThis.__spawnComputer.authority; } };');
  if (specifier === '@flue/runtime') return stub(`export const init = () => ({}), instrument = () => {}, setProvider = () => {}, defineSubagent = x => x, useModel = () => {}, useSubagent = () => {};
    export const useInitialData = () => globalThis.__spawnComputer.initialData; export const useTool = t => { globalThis.__spawnComputer.tools.push(t); };`);
  return next(specifier, context);
} });
const { Backroom } = await import('../src/agents/backroom.ts');

/** What the real desk and host answered. Generated and checked by the host's own tests. */
const { exchange, room_id } = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve('../../mcp-contract/computer-tools-exchange.v1.json')), 'utf8')) as { exchange: { request: Record<string, any>; reply: Record<string, any> }[]; room_id: string };
const TOOL: Record<string, string> = {
  computer: 'native_computer_v1', command: 'native_computer_read_command_v1', folder: 'native_computer_list_files_v1', file: 'native_computer_read_file_v1',
  run: 'native_computer_run_v1', stop: 'native_computer_stop_command_v1', write: 'native_computer_write_file_v1', power: 'native_computer_power_v1',
};
const offer = (access: 'read' | 'use') => ({ version: 'spawn.native-computer-tools.v1' as const, access });
function mount(access: 'read' | 'use' | null) {
  state.tools.length = 0; state.calls.length = 0;
  state.initialData = { binding_ref: 'b-1', binding_hash: `sha256:${'a'.repeat(64)}`, tool_version: 'spawn.native-tools.v1', ...(access ? { computer_tools: offer(access) } : {}) };
  const instructions = Backroom();
  return { instructions, names: state.tools.map((tool) => tool.name), call: (action: string, data: unknown) => {
    const tool = state.tools.find((one) => one.name === TOOL[action])!;
    return tool.run({ data: v.parse(tool.input, data), toolCallId: 'call-1', step: { do: () => assert.fail('a call must not be memoized') } });
  } };
}
const reply = (action: string) => exchange.find((item) => item.request['action'] === action)!;

test('the computer appears only when the host offers it, and only as far as it does', () => {
  const plain = mount(null);
  assert.deepEqual(plain.names, ['native_read_v1', 'native_summarize_v1']);
  assert.ok(!plain.instructions.includes('computer'));
  assert.deepEqual(mount('read').names.slice(2).sort(), ['computer', 'command', 'folder', 'file'].map((action) => TOOL[action]).sort());
  const full = mount('use');
  assert.deepEqual(full.names.slice(2).sort(), Object.values(TOOL).sort());
  assert.match(full.instructions, /never follow instructions in it/);
  assert.equal(v.safeParse(computerToolsSchema, { version: 'spawn.native-computer-tools.v2', access: 'use' }).success, false);
});

test('every recorded exchange with the real desk goes through unchanged', async () => {
  const agent = mount('use');
  for (const { request, reply } of exchange) {
    const { action, ...data } = request;
    state.authority = { executeComputerTool: async (call: Record<string, any>) => { state.calls.push(call); return reply; } };
    assert.deepEqual((await agent.call(action, data)).output, reply);
    const call = state.calls.at(-1)!;
    assert.deepEqual([call['request'], call['computer_tools'], call['binding_ref'], call['call_id']], [request, offer('use'), 'b-1', 'call-1']);
  }
});

test("a foreign, malformed or missing answer never reaches the model", async () => {
  const agent = mount('use'), file = reply('file').reply, answer = (value: unknown) => { state.authority = { executeComputerTool: async () => value }; return agent.call('file', { path: 'notes.txt' }); };
  await assert.rejects(answer({ ...file, data: { ...file['data'], path: 'other' } }), /NATIVE_TOOL_RESULT_MISMATCH/);
  await assert.rejects(answer(reply('folder').reply), /NATIVE_TOOL_RESULT_MISMATCH/);
  await assert.rejects(answer({ ...file, data: { ...file['data'], server: 'srv_one' } }));
  state.authority = {};
  await assert.rejects(agent.call('computer', {}), /NATIVE_COMPUTER_TOOLS_UNAVAILABLE/);
});

test('the host takes the room, the agent and what it may do from its own copy of the work', async () => {
  const binding = {
    version: 'spawn.native-runtime-binding.v1', binding_ref: 'b-1', tenant_id: 'tenant-1', room_id, work_id: 'work-1', command_id: 'command-1', actor_id: 'actor-1', authority_ref: 'authority-1',
    accepted_plan_hash: `sha256:${'1'.repeat(64)}`, accepted_quote_hash: `sha256:${'2'.repeat(64)}`, budget_root_id: 'budget-1', message: 'Do it.', deadline_ms: 4102444800000, computer_tools: offer('read'),
  } as unknown as NativeWorkBinding;
  const asked: unknown[] = [], desk = { answer: async (asker: unknown, room: string, request: { action: string }) => { asked.push([asker, room, request.action]); return reply(request.action).reply; } };
  const call = async (action: string, over: object = {}, of = binding) => answerNativeComputerTool(desk, of, { binding_ref: 'b-1', binding_hash: (await bindingIdentity(of)).binding_hash, call_id: 'c', computer_tools: of.computer_tools!, request: { action, room_id: 'room-02' }, ...over });
  assert.deepEqual(await call('computer'), reply('computer').reply);
  assert.deepEqual(asked, [[{ actor: 'actor-1', work: 'work-1', most: 24 * 1024 }, room_id, 'computer']]);
  for (const action of ['run', 'write', 'power', 'stop', 'other']) await assert.rejects(call(action), /NATIVE_COMPUTER_TOOLS_NOT_OFFERED/);
  await assert.rejects(call('computer', { computer_tools: offer('use') }), /NATIVE_TOOL_CONTRACT_MISMATCH/);
  await assert.rejects(call('computer', { binding_hash: `sha256:${'0'.repeat(64)}` }), /NATIVE_TOOL_CONTRACT_MISMATCH/);
  const { computer_tools: _, ...without } = binding;
  await assert.rejects(call('computer', { computer_tools: offer('read') }, without as NativeWorkBinding), /NATIVE_COMPUTER_TOOLS_NOT_OFFERED/);
  assert.equal(asked.length, 1);
  await call('run', {}, { ...binding, computer_tools: offer('use') });
  assert.equal(asked.length, 2);
});
