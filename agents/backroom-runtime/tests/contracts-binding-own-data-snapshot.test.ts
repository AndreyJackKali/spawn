import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { parseBinding, parseRetainedBinding, type AcceptedWorkPreference } from '../src/contracts.ts';
import { fixtureBinding } from './native-fixture.ts';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

const pin: AcceptedWorkPreference = {
  version: 'spawn.accepted-work-preference.v1',
  selectionId: 'preference',
  releaseId: 'release',
  operationId: 'delivery',
  source: { ownerId: 'source', projectId: 'project', roomId: hash('room') },
  recipient: { ownerId: 'recipient', projectId: 'other-project', audienceId: 'reviewers' },
  childId: 'child',
  manifestSha256: hash('manifest'),
  revisionBindingDigest: hash('blinded-record'),
  objectSha256: hash('preference-text'),
  acceptedRevision: hash('verified-local-revision'),
  reviewReceipt: hash('review'),
  acceptanceReceipt: hash('local-acceptance'),
  authorityReceipt: hash('authority'),
};

test('parseBinding rejects getter accessors, non-enumerable properties, and symbol keys on binding and nested preference fields', async () => {
  const binding = await fixtureBinding('snapshot_own_data', { work_preference: pin });

  // Getter on top-level binding field must not be invoked
  let topGetterCalls = 0;
  const getterBinding = { ...binding };
  Object.defineProperty(getterBinding, 'binding_ref', {
    enumerable: true,
    configurable: true,
    get() {
      topGetterCalls++;
      return binding.binding_ref;
    },
  });
  assert.throws(() => parseBinding(getterBinding), /^Error: NATIVE_BINDING_INVALID$/);
  assert.equal(topGetterCalls, 0);

  // Getter on nested work_preference, source, and recipient fields must not be invoked
  let prefGetterCalls = 0;
  const getterPref = { ...pin };
  Object.defineProperty(getterPref, 'objectSha256', {
    enumerable: true,
    configurable: true,
    get() {
      prefGetterCalls++;
      return pin.objectSha256;
    },
  });
  assert.throws(() => parseBinding({ ...binding, work_preference: getterPref }), /^Error: NATIVE_BINDING_INVALID$/);
  assert.equal(prefGetterCalls, 0);

  let sourceGetterCalls = 0;
  const getterSource = { ...pin.source };
  Object.defineProperty(getterSource, 'roomId', {
    enumerable: true,
    configurable: true,
    get() {
      sourceGetterCalls++;
      return pin.source.roomId;
    },
  });
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, source: getterSource } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  assert.equal(sourceGetterCalls, 0);

  let recipientGetterCalls = 0;
  const getterRecipient = { ...pin.recipient };
  Object.defineProperty(getterRecipient, 'audienceId', {
    enumerable: true,
    configurable: true,
    get() {
      recipientGetterCalls++;
      return pin.recipient.audienceId;
    },
  });
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, recipient: getterRecipient } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  assert.equal(recipientGetterCalls, 0);

  // Non-enumerable required field and hidden non-enumerable extra field
  const nonEnumRequired = { ...binding };
  Object.defineProperty(nonEnumRequired, 'message', {
    value: binding.message,
    enumerable: false,
    configurable: true,
  });
  assert.throws(() => parseBinding(nonEnumRequired), /^Error: NATIVE_BINDING_INVALID$/);

  const hiddenExtraBinding = { ...binding };
  Object.defineProperty(hiddenExtraBinding, 'hidden', { value: 'smuggled', enumerable: false });
  assert.throws(() => parseBinding(hiddenExtraBinding), /^Error: NATIVE_BINDING_INVALID$/);

  const hiddenExtraSource = { ...pin.source };
  Object.defineProperty(hiddenExtraSource, 'hidden', { value: 'smuggled', enumerable: false });
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, source: hiddenExtraSource } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );

  // Unexpected Symbol keys and enumerable Symbol.dispose
  const sym = Symbol('extra');
  assert.throws(() => parseBinding({ ...binding, [sym]: 1 }), /^Error: NATIVE_BINDING_INVALID$/);
  assert.throws(
    () => parseBinding({ ...binding, work_preference: { ...pin, [sym]: 1 } }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  assert.throws(
    () => parseBinding({ ...binding, [Symbol.dispose]() {} }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
});

test('parseBinding ignores Object.prototype properties, avoids Proxy get traps, and accepts Workers RPC non-enumerable Symbol.dispose', async () => {
  const binding = await fixtureBinding('snapshot_proto_rpc', { work_preference: pin });

  // Non-enumerable Symbol.dispose from Workers RPC remains accepted on binding and nested objects
  const rpcBinding = Object.defineProperty({
    ...binding,
    work_preference: Object.defineProperty({
      ...pin,
      source: Object.defineProperty({ ...pin.source }, Symbol.dispose, { value() {}, enumerable: false }),
      recipient: Object.defineProperty({ ...pin.recipient }, Symbol.dispose, { value() {}, enumerable: false }),
    }, Symbol.dispose, { value() {}, enumerable: false }),
  }, Symbol.dispose, { value() {}, enumerable: false });
  assert.deepEqual(parseBinding(rpcBinding, binding.binding_ref), binding);

  // Revoked Proxy fails closed with NATIVE_BINDING_INVALID rather than raw TypeError
  const revoked = Proxy.revocable({ ...binding }, {});
  revoked.revoke();
  assert.throws(() => parseBinding(revoked.proxy), /^Error: NATIVE_BINDING_INVALID$/);

  // Proxy get trap must not override own data descriptors during valibot parsing
  let getTrapCalls = 0;
  const proxied = new Proxy({ ...binding }, {
    get(target, prop, receiver) {
      getTrapCalls++;
      if (prop === 'message') return 'forged-by-get-trap';
      return Reflect.get(target, prop, receiver);
    },
  });
  const parsedFromProxy = parseBinding(proxied, binding.binding_ref);
  assert.equal(getTrapCalls, 0);
  assert.equal(parsedFromProxy.message, binding.message);

  // Inherited property on Object.prototype must not satisfy a missing field or inject work_preference
  const withoutMessage = { ...binding } as Record<string, unknown>;
  delete withoutMessage.message;
  delete withoutMessage.work_preference;
  Object.defineProperty(Object.prototype, 'message', {
    value: 'inherited-from-object-prototype',
    configurable: true,
    enumerable: false,
    writable: true,
  });
  Object.defineProperty(Object.prototype, 'work_preference', {
    value: pin,
    configurable: true,
    enumerable: false,
    writable: true,
  });
  let parsedNoPref: ReturnType<typeof parseBinding>;
  try {
    assert.throws(() => parseBinding(withoutMessage));
    const plainWithoutPref = { ...binding } as Record<string, unknown>;
    delete plainWithoutPref.work_preference;
    parsedNoPref = parseBinding(plainWithoutPref, binding.binding_ref);
    assert.equal(Object.hasOwn(parsedNoPref, 'work_preference'), false);
  } finally {
    delete (Object.prototype as Record<string, unknown>).message;
    delete (Object.prototype as Record<string, unknown>).work_preference;
  }
  assert.equal(parsedNoPref.work_preference, undefined);
});

test('parseBinding reports a schema-invalid binding with the typed code, not a raw ValibotError', async () => {
  // Every snapshot failure above already fails as NATIVE_BINDING_INVALID;
  // a binding from the authority with a missing or mistyped field reached
  // v.parse and leaked the raw ValibotError message to bridge/provider
  // callers instead of the typed code they switch on.
  const binding = await fixtureBinding('snapshot_schema_invalid');
  const { message: _dropped, ...missingField } = binding;
  assert.throws(() => parseBinding(missingField), /^Error: NATIVE_BINDING_INVALID$/);
  assert.throws(
    () => parseBinding({ ...binding, deadline_ms: '512' }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  assert.throws(
    () => parseRetainedBinding({ ...binding, deadline_ms: '512' }),
    /^Error: NATIVE_BINDING_INVALID$/,
  );
  assert.equal(parseBinding(binding, binding.binding_ref).binding_ref, binding.binding_ref);
});
