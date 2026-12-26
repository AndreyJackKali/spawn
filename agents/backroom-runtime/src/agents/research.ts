'use agent';
import { nativeAdmissionRecoveryExtension } from '../admission-recovery-cloudflare.ts';
import * as v from 'valibot';
import { useInitialData, useModel } from '@flue/runtime';
import { NATIVE_RESEARCH_MODEL, NATIVE_RESEARCH_PROVIDER } from '../native-research-contract.ts';

// The same shapes researchBindingSchema requires of a retained binding: the
// initial data is copied from one, so anything looser here would let dispatch
// name an empty binding or carry blank, unbounded system instructions.
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const initialData = v.strictObject({
  binding_ref: identifier,
  binding_hash: digest,
  system_instructions: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(32768),
    v.check((value) => value.isWellFormed() && value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Mn}\p{Me}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Co}\p{Noncharacter_Code_Point}\uFFFC]/gu, '').length > 0),
  ),
});

/** A separately versioned one-call INDEX-09 role. No tools, subagents, hooks,
 * environment or compaction. Its output is only a native review candidate. */
export function NativeResearch() {
  const binding = useInitialData<v.InferOutput<typeof initialData>>();
  useModel(`${NATIVE_RESEARCH_PROVIDER}/${NATIVE_RESEARCH_MODEL}`, { thinkingLevel: 'off', compaction: false });
  return binding.system_instructions;
}
NativeResearch.agentName = 'spawn-native-research-v2';
NativeResearch.initialData = initialData;
NativeResearch.durability = { maxAttempts: 3, timeoutMs: 60_000 };

export const cloudflare = nativeAdmissionRecoveryExtension('spawn-native-research-v2');
