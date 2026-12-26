import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  applyRecipientCommand,
  initialRecipientState,
  type RecipientScope,
  type RecipientState,
} from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';
import {
  buildAcceptedPreferencePin,
  type RetrievedWorkPreference,
} from '../src/backroom-privacy/knowledge-run-preference.ts';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

async function acceptedFixture(
  text = 'Number each handoff item.',
): Promise<{
  scope: RecipientScope;
  state: RecipientState;
  view: RetrievedWorkPreference;
}> {
  const scope: RecipientScope = {
    ownerId: 'recipient',
    projectId: 'project',
    childId: 'local-child',
  };
  const view: RetrievedWorkPreference = {
    selectionId: 'sel',
    operationId: 'op',
    releaseId: 'release',
    mediaType: 'text/plain',
    purpose: 'retrieve',
    text,
    source: { ownerId: 'donor', projectId: 'donor-project', roomId: hash('room') },
    recipient: { ownerId: scope.ownerId, projectId: scope.projectId, audienceId: 'team' },
    manifestSha256: hash('manifest'),
    revisionBindingDigest: hash('signed blinded revision'),
    objectSha256: hash(text),
  };
  const source = {
    releaseDigest: view.manifestSha256,
    revisionDigest: view.revisionBindingDigest,
  };
  const reviewReceipt = hash('review');
  let state = initialRecipientState(view.objectSha256, [source]);
  const port = {
    async transact(_authorizedScope: RecipientScope, _command: unknown, _key: string, _fp: string, apply: (s: RecipientState) => { next: RecipientState; reply: unknown }) {
      const applied = apply(state);
      state = applied.next;
      return applied.reply;
    },
  };
  await applyRecipientCommand(port as never, scope, {
    kind: 'review',
    id: 'critic',
    review: {
      candidate: view.objectSha256,
      predecessor: null,
      epoch: 0,
      sources: [source],
      reviewReceipt,
      verdict: 'supports',
    },
  });
  await applyRecipientCommand(port as never, scope, {
    kind: 'accept',
    id: 'accept',
    candidate: view.objectSha256,
    predecessor: null,
    epoch: 0,
    reviewReceipt,
    revision: hash('local revision'),
    acceptanceReceipt: hash('accept'),
    authorityReceipt: hash('authority'),
  });
  return { scope, state, view };
}

describe('buildAcceptedPreferencePin runtime input guards', () => {
  it('rejects null, undefined, primitive, and array arguments with WORK_PREFERENCE_NOT_ACCEPTED instead of TypeError', async () => {
    const { scope, state, view } = await acceptedFixture();
    const invalidObjects = [null, undefined, [], 'bad', 42] as const;

    for (const bad of invalidObjects) {
      expect(() =>
        buildAcceptedPreferencePin(bad as unknown as RecipientScope, state, view),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
      expect(() =>
        buildAcceptedPreferencePin(scope, bad as unknown as RecipientState, view),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
      expect(() =>
        buildAcceptedPreferencePin(scope, state, bad as unknown as RetrievedWorkPreference),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
      expect(() =>
        buildAcceptedPreferencePin(scope, state, {
          ...view,
          recipient: bad as unknown as RetrievedWorkPreference['recipient'],
        }),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
      expect(() =>
        buildAcceptedPreferencePin(scope, state, {
          ...view,
          source: bad as unknown as RetrievedWorkPreference['source'],
        }),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
    }

    for (const badAccepted of [{}, 'bad', [], { sources: 'bad' }, { sources: null }]) {
      expect(() =>
        buildAcceptedPreferencePin(
          scope,
          { ...state, accepted: badAccepted } as unknown as RecipientState,
          view,
        ),
      ).toThrowError('WORK_PREFERENCE_NOT_ACCEPTED');
    }
  });

  it('refuses accepted text the receiving runtime can never carry, even when its hash matches', async () => {
    // Each text is the accepted candidate (objectSha256 is its hash), so
    // only the text form can refuse it: preferenceTaskMessage requires
    // well-formed, visible text of at most 32,768 code units. A lone
    // surrogate hashes as U+FFFD, so it would otherwise pin an object
    // whose bytes are the replacement character, not the retrieved text.
    // The visible set is the runtime's (work-preference.ts): private-use,
    // noncharacter, U+FFFC and format-control-only text is blank there too.
    for (const text of ['', '\ud800', '\u200b\ufe0f', 'x'.repeat(32_769),
      '\ue000\u{f0000}', '\ufdd0\u{10ffff}', '\ufffc', '\u0600']) {
      const { scope, state, view } = await acceptedFixture(text);
      expect(() => buildAcceptedPreferencePin(scope, state, view)).toThrowError(
        'WORK_PREFERENCE_NOT_ACCEPTED',
      );
    }
    const { scope, state, view } = await acceptedFixture('cafe\u0301 handoffs');
    expect(buildAcceptedPreferencePin(scope, state, view).objectSha256).toBe(
      view.objectSha256,
    );
  });

  it('still builds a pin for valid accepted state and projection', async () => {
    const { scope, state, view } = await acceptedFixture();
    const pin = buildAcceptedPreferencePin(scope, state, view);
    expect(pin.version).toBe('spawn.accepted-work-preference.v1');
    expect(pin.source).toEqual(view.source);
    expect(pin.recipient).toEqual(view.recipient);
    expect(pin.childId).toBe(scope.childId);
  });
});
