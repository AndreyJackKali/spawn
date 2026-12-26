import { createHash } from 'node:crypto';
import { recipientLocalReuse, type RecipientScope, type RecipientState } from './knowledge-recipient-lifecycle.ts';

/** Only the receiving host supplies this projection, from its current authenticated Rings readPreference operation. */
export interface RetrievedWorkPreference {
  selectionId: string;
  releaseId: string;
  operationId: string;
  manifestSha256: string;
  revisionBindingDigest: string;
  objectSha256: string;
  mediaType: 'text/plain';
  purpose: 'retrieve';
  text: string;
  source: { ownerId: string; projectId: string; roomId: string };
  recipient: { ownerId: string; projectId: string; audienceId: string };
}

/** Create the immutable pin before sealing the native work binding. This helper is for a directly accepted
 * preference (candidate = its exact UTF-8 bytes), rather than a procedure derived from several sources.
 * The caller reads state under the recipient's authorization for this child. A pin never grants retrieval. */
export function buildAcceptedPreferencePin(scope: RecipientScope, state: RecipientState, view: RetrievedWorkPreference) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      !state || typeof state !== 'object' || Array.isArray(state) ||
      !state.accepted || typeof state.accepted !== 'object' || Array.isArray(state.accepted) ||
      !Array.isArray(state.accepted.sources) ||
      !view || typeof view !== 'object' || Array.isArray(view) ||
      !view.recipient || typeof view.recipient !== 'object' || Array.isArray(view.recipient) ||
      !view.source || typeof view.source !== 'object' || Array.isArray(view.source)) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  const accepted = state.accepted;
  const source = accepted?.sources[0];
  // The pin is sealed directly into the native work binding, whose
  // work-preference schema carries identifiers and bare SHA-256 digests.
  // Validate those exact forms here: a merely non-blank identity (with a
  // space, slash, control or more than 200 characters), a non-digest source
  // room/manifest/revision, or a malformed receipt would otherwise build a
  // pin that the receiving runtime can never carry.
  const identifier = (value: unknown): value is string =>
    typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value);
  const digest = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  // The receiving runtime's preferenceTaskMessage only carries text that
  // is well-formed, visible and at most 32,768 code units, and it refuses
  // after preparePreferenceDispatch has recorded the immutable intent.
  // Refuse unusable text here, before the pin is sealed: a lone surrogate
  // has no UTF-8 encoding (its hash below is the hash of U+FFFD, so it
  // collides with that replacement character's object), and an empty,
  // blank-rendering or overlong text can never be dispatched either.
  // The visible set mirrors the runtime's (work-preference.ts): default-
  // ignorable, white space, C0/C1 and other format controls (Cf),
  // private-use (Co), noncharacter and U+FFFC code points, U+2800, the
  // Hangul fillers, U+FFF9-U+FFFB, U+13430-U+1343F and lone Mn/Me
  // combining marks render as nothing on their own.
  const usableText = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 32_768 &&
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value) &&
    value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\p{Co}\p{Noncharacter_Code_Point}\u2800\u115f\u1160\u3164\uffa0\uFFFC\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Mn}\p{Me}]/gu, '').length > 0;
  // Scope and recipient owner/project are checked before their equality
  // test below: matching malformed values on both sides must not satisfy it
  // and seal an unusable recipient into the pin.
  if (!identifier(scope.ownerId) || !identifier(scope.projectId) || !identifier(scope.childId) ||
      !identifier(view.selectionId) || !identifier(view.releaseId) ||
      !identifier(view.operationId) || !identifier(view.source.ownerId) ||
      !identifier(view.source.projectId) || !digest(view.source.roomId) ||
      !identifier(view.recipient.ownerId) || !identifier(view.recipient.projectId) ||
      !identifier(view.recipient.audienceId) ||
      !digest(view.manifestSha256) || !digest(view.revisionBindingDigest) ||
      !digest(view.objectSha256) ||
      !digest(accepted.reviewReceipt) || !digest(accepted.acceptanceReceipt) ||
      !digest(accepted.authorityReceipt) ||
      accepted.reviewReceipt === accepted.acceptanceReceipt ||
      accepted.reviewReceipt === accepted.authorityReceipt ||
      accepted.acceptanceReceipt === accepted.authorityReceipt) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  if (!accepted || recipientLocalReuse(state) !== accepted.revision || view.purpose !== 'retrieve' ||
      view.mediaType !== 'text/plain' || view.recipient.ownerId !== scope.ownerId ||
      view.recipient.projectId !== scope.projectId || accepted.candidate !== view.objectSha256 ||
      !usableText(view.text) ||
      createHash('sha256').update(view.text, 'utf8').digest('hex') !== view.objectSha256 ||
      accepted.sources.length !== 1 || !source || source.releaseDigest !== view.manifestSha256 ||
      source.revisionDigest !== view.revisionBindingDigest) {
    throw Error('WORK_PREFERENCE_NOT_ACCEPTED');
  }
  return {
    version: 'spawn.accepted-work-preference.v1' as const, selectionId: view.selectionId, releaseId: view.releaseId,
    operationId: view.operationId, manifestSha256: view.manifestSha256, revisionBindingDigest: view.revisionBindingDigest,
    objectSha256: view.objectSha256,
    // Project only the declared fields: undeclared properties on the
    // supplied view must not ride into the sealed pin.
    source: { ownerId: view.source.ownerId, projectId: view.source.projectId, roomId: view.source.roomId },
    recipient: { ownerId: view.recipient.ownerId, projectId: view.recipient.projectId, audienceId: view.recipient.audienceId },
    childId: scope.childId,
    acceptedRevision: accepted.revision, reviewReceipt: accepted.reviewReceipt,
    acceptanceReceipt: accepted.acceptanceReceipt, authorityReceipt: accepted.authorityReceipt,
  };
}
