import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { NativeRuntimeBridge, type RuntimeConversation } from '../src/bridge.ts';
import type { AcceptedWorkPreference, NativeAuthority } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pin: AcceptedWorkPreference = {
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference', releaseId: 'release', operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child',
  manifestSha256: hash('manifest'), revisionBindingDigest: hash('blinded-record'),
  objectSha256: hash('Use numbered written handoffs'),
  acceptedRevision: hash('verified-local-revision'), reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'), authorityReceipt: hash('authority'),
};

async function sendWithMessage(name: string, message: string) {
  const binding = await fixtureBinding(name, { work_preference: pin, message });
  let prepareCalls = 0;
  const authority: NativeAuthority = {
    resolveWork: async () => binding,
    prepareDispatch: async () => { throw new Error('unexpected ordinary prepare'); },
    preparePreferenceDispatch: async () => {
      prepareCalls++;
      return 'Use numbered written handoffs';
    },
    recordAdmission: async () => {},
    readAdmission: async () => null,
    resolveConversation: async () => binding,
    executeModel: async () => { throw new Error('unused'); },
    executeTool: async () => { throw new Error('unused'); },
    stop: async () => {},
  };
  const conversation = (): RuntimeConversation => ({
    async dispatch() {
      return { submissionId: 'sub_pref_1', acceptedAt: '2026-12-01T00:00:00.000Z', uid: 'uid_pref_1' };
    },
    async read() { return null; },
    async abort() {},
  });
  const bridge = new NativeRuntimeBridge(authority, conversation);
  let failure: unknown;
  try {
    await bridge.send(binding.binding_ref);
  } catch (error) {
    failure = error;
  }
  return { failure, prepareCalls };
}

// preparePreferenceDispatch pins the binding/pin and releases the preference
// text, so a task that can never fit beside that text must be refused before
// it, not after: a failed send must not leave a prepared intent behind.
test('an oversize preference task is refused before preparePreferenceDispatch', async () => {
  const { failure, prepareCalls } = await sendWithMessage('pref_oversize', 'x'.repeat(32_768));
  assert.match(String((failure as Error)?.message), /NATIVE_PREFERENCE_TASK_TOO_LARGE/);
  assert.equal(prepareCalls, 0);
});

test('an ill-formed preference task is refused before preparePreferenceDispatch', async () => {
  const { failure, prepareCalls } = await sendWithMessage('pref_ill_formed', '\ud800');
  // The fresh binding schema rejects ill-formed strings before the task
  // preflight is reached; both boundaries precede preference preparation.
  assert.match(String((failure as Error)?.message), /NATIVE_BINDING_INVALID/);
  assert.equal(prepareCalls, 0);
});
