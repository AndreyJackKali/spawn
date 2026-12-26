import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as v from 'valibot';

// research.ts imports the Flue runtime (and, through the admission-recovery
// extension, its Cloudflare entry); stub both so the agent's initial-data
// schema can be exercised without a Flue host.
const stub = [
  'export const useInitialData = () => ({});',
  'export const useModel = () => {};',
  'export const extend = (value) => value;',
].join('\n');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@flue/runtime' || specifier === '@flue/runtime/cloudflare') {
      return { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { NativeResearch } = await import('../src/agents/research.ts');
const schema = NativeResearch.initialData;

const valid = {
  binding_ref: 'binding-1',
  binding_hash: `sha256:${'a'.repeat(64)}`,
  system_instructions: 'Research the question and report what you find.',
};

test('research agent initial data is bound to the binding shapes', () => {
  assert.equal(v.safeParse(schema, valid).success, true);
  const invalid = [
    { ...valid, binding_ref: '' },
    { ...valid, binding_ref: 'not an identifier' },
    { ...valid, binding_hash: '' },
    { ...valid, binding_hash: 'sha256:not-a-digest' },
    { ...valid, system_instructions: '' },
    { ...valid, system_instructions: '\u200b\u2060' },
    { ...valid, system_instructions: '\u0301\u20dd' },
    { ...valid, system_instructions: '\uE000\u{F0000}' },
    { ...valid, system_instructions: '\uFDD0\u{1FFFE}' },
    { ...valid, system_instructions: '\uFFFC' },
    { ...valid, system_instructions: 'x'.repeat(32769) },
    { ...valid, system_instructions: 'lone surrogate \ud800' },
  ];
  for (const payload of invalid) {
    assert.equal(v.safeParse(schema, payload).success, false, JSON.stringify(payload));
  }
});
