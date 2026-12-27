import { existingAdmission, type NativeAdmissionRecovery } from './admission-recovery.ts';
import * as v from 'valibot';
import { assertPreferenceTask, preferenceTaskMessage } from './work-preference.ts';
import {
  bindingIdentity, nativeConversationError, parseBinding, parseRetainedBinding, receiptSchema, requireCondition,
  type NativeAuthority, type NativeDispatchReceipt,
} from './contracts.ts';

export interface RuntimeConversation {
  dispatch(input: { message: string; initialData: unknown; idempotencyKey: string }): Promise<NativeDispatchReceipt>;
  read(submissionId: string): Promise<unknown>;
  abort(): Promise<void>;
}

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

function assertIdentifier(value: unknown, code: string): asserts value is string {
  requireCondition(typeof value === 'string' && IDENTIFIER_PATTERN.test(value), code);
}

function hasMethods(value: unknown, methods: readonly string[]): boolean {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return methods.every(method => typeof record[method] === 'function');
  } catch {
    return false;
  }
}

export class NativeRuntimeBridge {
  private native: NativeAuthority;
  private conversation: (id: string) => RuntimeConversation;
  private readonly recoverAdmission?: NativeAdmissionRecovery;

  constructor(native: NativeAuthority, conversation: (id: string) => RuntimeConversation, recoverAdmission?: NativeAdmissionRecovery) {
    requireCondition(
      hasMethods(native, ['resolveWork', 'prepareDispatch', 'recordAdmission', 'readAdmission', 'stop']),
      'NATIVE_AUTHORITY_UNAVAILABLE',
    );
    requireCondition(typeof conversation === 'function', 'NATIVE_CONVERSATION_UNAVAILABLE');
    this.native = native;
    this.conversation = conversation;
    this.recoverAdmission = recoverAdmission;
  }

  private openConversation(id: string): RuntimeConversation {
    let conv: RuntimeConversation;
    try {
      conv = this.conversation(id);
    } catch (error) {
      throw nativeConversationError(error, 'NATIVE_CONVERSATION_UNAVAILABLE');
    }
    requireCondition(hasMethods(conv, ['dispatch', 'read', 'abort']), 'NATIVE_CONVERSATION_UNAVAILABLE');
    return conv;
  }

  async send(bindingRef: string): Promise<NativeDispatchReceipt> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    const binding = parseBinding(await this.native.resolveWork(bindingRef, 'dispatch'), bindingRef);
    const intent = await bindingIdentity(binding);
    const pin = binding.work_preference;
    const recoverExpired = async (): Promise<NativeDispatchReceipt> => {
      const readPreferenceAdmission = pin ? this.native.readPreferenceAdmission : undefined;
      if (pin) requireCondition(typeof readPreferenceAdmission === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
      const recorded = await existingAdmission(() => pin
        ? Reflect.apply(readPreferenceAdmission!, this.native, [structuredClone(intent), structuredClone(pin)])
        : this.native.readAdmission(binding.binding_ref), 'NATIVE_ADMISSION_NOT_RECORDED');
      if (recorded) return recorded;
      const recovered = await this.recoverAdmission?.({ binding_ref: intent.binding_ref, binding_hash: intent.binding_hash,
        conversation_id: intent.conversation_id, delivery_key: intent.delivery_key });
      requireCondition(recovered, 'NATIVE_MODEL_DEADLINE_EXCEEDED');
      const receipt = v.parse(receiptSchema, recovered);
      if (pin) {
        const current = await existingAdmission(() => Reflect.apply(readPreferenceAdmission!, this.native,
          [structuredClone(intent), structuredClone(pin)]), 'NATIVE_ADMISSION_NOT_RECORDED');
        if (current) requireCondition(current.submissionId === receipt.submissionId && current.uid === receipt.uid &&
          current.acceptedAt === receipt.acceptedAt, 'NATIVE_SUBMISSION_MISMATCH');
      }
      await this.native.recordAdmission(structuredClone(intent), structuredClone(receipt));
      return receipt;
    };
    // Expiry prevents a fresh delivery; it must not hide an existing original.
    if (Date.now() >= binding.deadline_ms) return recoverExpired();
    // Validate the conversation handle before any authority side-effect: a
    // failed send must not leave a prepared intent with no dispatch behind.
    const conversation = this.openConversation(intent.conversation_id);
    let message = binding.message;
    if (binding.external_tools) requireCondition(hasMethods(this.native, ['executeExternalTool']), 'NATIVE_EXTERNAL_TOOLS_UNAVAILABLE');
    if (binding.computer_tools) requireCondition(hasMethods(this.native, ['executeComputerTool']), 'NATIVE_COMPUTER_TOOLS_UNAVAILABLE');
    if (pin) {
      // The task is already known: refuse a blank-rendering one before
      // preparePreferenceDispatch records or recovers the immutable intent,
      // so a rejected send leaves no prepared intent with no dispatch.
      assertPreferenceTask(binding.message);
      const preparePreferenceDispatch = this.native.preparePreferenceDispatch;
      requireCondition(typeof preparePreferenceDispatch === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
      const text = await Reflect.apply(preparePreferenceDispatch, this.native, [structuredClone(intent), structuredClone(pin)]);
      message = preferenceTaskMessage(binding.message, text, pin);
    } else {
      await this.native.prepareDispatch(structuredClone(intent));
    }
    // Preparation may have outlived the deadline. Only read recovery is legal now.
    if (Date.now() >= binding.deadline_ms) return recoverExpired();
    const receipt = v.parse(receiptSchema, await conversation.dispatch({
      message,
      initialData: { binding_ref: binding.binding_ref, binding_hash: intent.binding_hash,
        tool_version: binding.tool_version,
        ...(binding.external_tools ? { external_tools: structuredClone(binding.external_tools) } : {}),
        ...(binding.computer_tools ? { computer_tools: structuredClone(binding.computer_tools) } : {}), ...(pin ? { work_preference: structuredClone(pin) } : {}) },
      idempotencyKey: intent.delivery_key,
    }));
    await this.native.recordAdmission(structuredClone(intent), structuredClone(receipt));
    return receipt;
  }

  async read(bindingRef: string, submissionId: string): Promise<unknown> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    assertIdentifier(submissionId, 'NATIVE_SUBMISSION_ID_INVALID');
    const binding = parseRetainedBinding(await this.native.resolveWork(bindingRef, 'read'), bindingRef);
    const intent = await bindingIdentity(binding);
    // Work that was never admitted has no receipt to read, as in NativeResearchBridge.read.
    const pin = binding.work_preference;
    const readPreferenceAdmission = pin ? this.native.readPreferenceAdmission : undefined;
    if (pin) requireCondition(typeof readPreferenceAdmission === 'function', 'NATIVE_PREFERENCE_AUTHORITY_REQUIRED');
    const admission = pin
      ? await Reflect.apply(readPreferenceAdmission!, this.native, [structuredClone(intent), structuredClone(pin)])
      : await this.native.readAdmission(binding.binding_ref);
    requireCondition(admission !== null && admission !== undefined, 'NATIVE_ADMISSION_NOT_RECORDED');
    const receipt = v.parse(receiptSchema, admission);
    requireCondition(receipt.submissionId === submissionId, 'NATIVE_SUBMISSION_MISMATCH');
    const output = await this.openConversation(intent.conversation_id).read(receipt.submissionId);
    if (pin) {
      const currentAdmission = await Reflect.apply(readPreferenceAdmission!, this.native, [structuredClone(intent), structuredClone(pin)]);
      requireCondition(currentAdmission !== null && currentAdmission !== undefined, 'NATIVE_ADMISSION_NOT_RECORDED');
      const current = v.parse(receiptSchema, currentAdmission);
      requireCondition(current.submissionId === receipt.submissionId && current.uid === receipt.uid &&
        current.acceptedAt === receipt.acceptedAt, 'NATIVE_SUBMISSION_MISMATCH');
    }
    return output;
  }

  async abort(bindingRef: string): Promise<void> {
    assertIdentifier(bindingRef, 'NATIVE_BINDING_REF_INVALID');
    const binding = parseRetainedBinding(await this.native.resolveWork(bindingRef, 'abort'), bindingRef);
    const intent = await bindingIdentity(binding);
    // Stop the native run first: it is the one effect that still works when
    // the conversation handle is broken, and the run may already be live.
    // The refusal still surfaces below when the conversation cannot be
    // opened, so a broken handle is never reported as a clean abort. A
    // failing stop must not skip the conversation abort either: both effects
    // are attempted, and the first failure surfaces.
    let failure: unknown;
    let failed = false;
    try {
      await this.native.stop(binding.binding_ref);
    } catch (error) {
      failure = error;
      failed = true;
    }
    try {
      const conversation = this.openConversation(intent.conversation_id);
      await conversation.abort();
    } catch (error) {
      if (!failed) { failure = error; failed = true; }
    }
    if (failed) throw failure;
  }
}
