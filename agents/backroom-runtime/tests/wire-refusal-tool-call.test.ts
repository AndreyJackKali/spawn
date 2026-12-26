import assert from 'node:assert/strict';
import test from 'node:test';
import type { Api, Model } from '@earendil-works/pi-ai';
import { MODEL_ID, PROVIDER_ID, WIRE_PROTOCOL } from '../src/contracts.ts';
import { assistantFromResponse } from '../src/wire.ts';

const model = {
  id: MODEL_ID, name: MODEL_ID, api: WIRE_PROTOCOL, provider: PROVIDER_ID,
  baseUrl: 'https://native.invalid', reasoning: false, input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_384, maxTokens: 2048,
} as unknown as Model<Api>;

const response = (message: Record<string, unknown>, finishReason: string) =>
  JSON.stringify({
    id: 'gen_1', model: MODEL_ID,
    choices: [{ message: { role: 'assistant', ...message }, finish_reason: finishReason }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  });

const toolCall = {
  id: 'call_1', type: 'function',
  function: { name: 'native_read_v1', arguments: '{"ref":"a"}' },
};

test('assistantFromResponse refuses a tool call paired with a model refusal', () => {
  // A refusal is the model declining the turn; a tool call beside it would
  // still be emitted as a tool request for the caller to dispatch.
  assert.throws(
    () => assistantFromResponse(
      response({ content: null, refusal: 'I cannot help with that.', tool_calls: [toolCall] }, 'tool_calls'),
      model, 200),
    /NATIVE_FINISH_REASON_MISMATCH/,
  );
});

test('assistantFromResponse keeps a plain refusal and a plain tool call', () => {
  const refusal = assistantFromResponse(
    response({ content: null, refusal: 'I cannot help with that.' }, 'stop'), model, 200);
  assert.equal(refusal.stopReason, 'stop');
  assert.deepEqual(refusal.content, [{ type: 'text', text: 'I cannot help with that.' }]);
  const call = assistantFromResponse(
    response({ content: null, refusal: null, tool_calls: [toolCall] }, 'tool_calls'), model, 200);
  assert.equal(call.stopReason, 'toolUse');
  assert.equal(call.content[0]?.type, 'toolCall');
});
