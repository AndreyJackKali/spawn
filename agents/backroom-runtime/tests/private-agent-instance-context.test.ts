import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import {
  normalizeContext,
  type SimpleStreamOptions,
  type Tool,
} from '@earendil-works/pi-ai';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { nativeExecutionInstrumentation } from '../src/execution-context.ts';
import { NATIVE_RESEARCH_EMPTY_ROSTER } from '../src/native-research-contract.ts';
import {
  PRIVATE_AGENT_OWNER,
  PRIVATE_AGENT_PROTOCOL,
  PRIVATE_AGENT_MESSAGE,
  PRIVATE_AGENT_SYSTEM,
  PRIVATE_AGENT_STATUS,
  privateAgentConversation,
  type PrivateAgentAuthority,
  type PrivateAgentBinding,
  type PrivateAgentReceipt,
  type PrivateAgentSelector,
} from '../src/private-agent-contract.ts';
import { privateAgentProvider } from '../src/private-agent-provider.ts';

const task = JSON.parse(
  readFileSync(
    new URL('./fixtures/flue-2.3.0-task.json', import.meta.url),
    'utf8',
  ),
) as Tool;

async function makeBinding(
  selector: PrivateAgentSelector,
): Promise<PrivateAgentBinding> {
  const payload = {
    version: PRIVATE_AGENT_PROTOCOL,
    runtime_owner: PRIVATE_AGENT_OWNER,
    selector,
    owner_hash: await sha256('owner'),
    binding_ref: `binding-${selector.room_id}`,
    conversation_id: privateAgentConversation(selector),
    delivery_key: `delivery-${selector.room_id}`,
    deadline_ms: Date.now() + 120_000,
  };
  return {
    ...payload,
    binding_hash: await sha256(canonicalJson(payload)),
  };
}

async function fixture() {
  const selectorA = {
    owner_id: 'owner',
    project_id: 'project',
    room_id: 'room-a',
    run_id: 'run',
    run_epoch: 1,
  };
  const selectorB = { ...selectorA, room_id: 'room-b' };
  const bindingA = await makeBinding(selectorA);
  const bindingB = await makeBinding(selectorB);
  const bindings = new Map([
    [bindingA.conversation_id, bindingA],
    [bindingB.conversation_id, bindingB],
  ]);
  let resolveCalls = 0;
  const executed: string[] = [];
  const native: PrivateAgentAuthority = {
    resolve: async () => bindingA,
    resolveConversation: async (conversationId: string) => {
      resolveCalls++;
      const binding = bindings.get(conversationId);
      if (!binding) throw new Error('unknown conversation');
      return structuredClone(binding);
    },
    admitted: async () => {},
    admission: async () => null,
    stop: async () => {},
    execute: async (ticket) => {
      executed.push(ticket.binding_ref);
      const binding = [bindingA, bindingB].find(
        (candidate) => candidate.binding_hash === ticket.binding_hash,
      );
      const receipt: PrivateAgentReceipt = {
        version: PRIVATE_AGENT_PROTOCOL,
        binding_hash: ticket.binding_hash,
        state: 'succeeded',
        result_ref: await sha256(`result-${binding?.binding_ref ?? 'none'}`),
      };
      return receipt;
    },
  };
  const provider = privateAgentProvider(() => native),
    model = provider.getModels()[0],
    instrumentation = nativeExecutionInstrumentation();
  const context = () =>
    normalizeContext({
      systemPrompt:
        PRIVATE_AGENT_SYSTEM +
        '\n\n' +
        NATIVE_RESEARCH_EMPTY_ROSTER +
        '\n\nDate: Mon, Nov 23, 2026',
      tools: [structuredClone(task)],
      messages: [
        { role: 'user', content: PRIVATE_AGENT_MESSAGE, timestamp: 0 },
      ],
    });
  const invoke = (flue: unknown, options?: SimpleStreamOptions) =>
    instrumentation.interceptor(
      { type: 'model', turnId: 'transient' },
      flue as never,
      () => provider.streamSimple(model, context(), options ?? {}).result(),
    );
  return {
    bindingA,
    bindingB,
    invoke,
    resolveCalls: () => resolveCalls,
    executed: () => executed,
  };
}

test('private dispatch still executes when the event and instance ids agree', async () => {
  const f = await fixture();
  const output = await f.invoke({
    instanceId: f.bindingA.conversation_id,
    eventContext: { id: f.bindingA.conversation_id },
  });
  assert.equal(output.stopReason, 'stop');
  assert.deepEqual(output.content, [
    { type: 'text', text: PRIVATE_AGENT_STATUS },
  ]);
  assert.deepEqual(f.executed(), [f.bindingA.binding_ref]);
});

test('private dispatch refuses an event id naming another room instead of executing it', async () => {
  const f = await fixture();
  // The instance is room A, but the event context names room B's valid
  // conversation: preferring the event id would resolve and execute
  // room B's retained work inside room A's turn.
  const output = await f.invoke({
    instanceId: f.bindingA.conversation_id,
    eventContext: { id: f.bindingB.conversation_id },
  });
  assert.equal(output.stopReason, 'error');
  assert.equal(output.errorMessage, 'PRIVATE_ROOM_RUNTIME_UNAVAILABLE');
  assert.equal(f.resolveCalls(), 0);
  assert.deepEqual(f.executed(), []);
});

test('private dispatch refuses a malformed event context before resolving', async () => {
  const f = await fixture();
  for (const flue of [
    { instanceId: f.bindingA.conversation_id, eventContext: null },
    { instanceId: f.bindingA.conversation_id, eventContext: { id: 123 } },
    {
      instanceId: f.bindingA.conversation_id,
      eventContext: { id: '\u2060\u0301' },
    },
    { instanceId: '   ' },
    { instanceId: '\uE000' },
    { instanceId: '\uFFFE' },
    { eventContext: { id: '\uFDD0' } },
    { eventContext: { id: '\u{1FFFE}' } },
  ]) {
    const output = await f.invoke(flue);
    assert.equal(output.stopReason, 'error');
    assert.equal(output.errorMessage, 'PRIVATE_ROOM_RUNTIME_UNAVAILABLE');
  }
  assert.equal(f.resolveCalls(), 0);
  assert.deepEqual(f.executed(), []);
});
