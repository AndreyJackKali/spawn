import * as v from 'valibot';
import { nativeErrorCode, receiptSchema, requireCondition, sha256, type NativeDispatchReceipt } from './contracts.ts';

/** Lookup only: this port must never prepare or enqueue a new delivery. */
export interface NativeAdmissionLookup {
  binding_ref: string;
  binding_hash: string;
  conversation_id: string;
  delivery_key: string;
}
export type NativeAdmissionRecovery = (intent: NativeAdmissionLookup) => Promise<NativeDispatchReceipt | null>;
export interface NativeAdmissionNamespace {
  getByName(name: string): { recoverNativeAdmission(intent: NativeAdmissionLookup): Promise<NativeDispatchReceipt | null> };
}

/** Native authorities historically use either null or a typed missing-admission error. */
export async function existingAdmission(read: () => Promise<unknown>, missingCode: string): Promise<NativeDispatchReceipt | null> {
  let value: unknown;
  try { value = await read(); }
  catch (error) {
    if (nativeErrorCode(error, '') === missingCode) return null;
    throw error;
  }
  return value === null || value === undefined ? null : v.parse(receiptSchema, value);
}

const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const identifier = v.pipe(v.string(), v.regex(identifierPattern));
const researchConversationPattern =
  /^spawn-research-v2~[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}~[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}~[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const researchConversation = v.pipe(v.string(), v.regex(researchConversationPattern));
const lookupSchema = v.strictObject({
  binding_ref: identifier,
  binding_hash: v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/)),
  conversation_id: v.union([identifier, researchConversation]),
  delivery_key: identifier,
});

/** Frozen Flue 2.3.0 keyed-delivery format. Keep this covered by the workerd gate. */
export async function keyedSubmissionId(agent: string, intent: NativeAdmissionLookup): Promise<string> {
  // The frozen key format joins the three names with newlines, so a name
  // carrying a newline shifts the field boundaries: agent "a\nb" with
  // conversation "c" would hash exactly like agent "a" with conversation
  // "b\nc", and one agent's admission could be recovered as another's.
  // The lookup schema already holds conversation/delivery to their
  // grammars (a conversation may also be a research one); hold the agent
  // name (and direct callers of this export) to the same grammars before
  // hashing. Valid names hash to the same frozen id as before.
  requireCondition(
    typeof agent === 'string' && identifierPattern.test(agent) &&
    (identifierPattern.test(intent.conversation_id) || researchConversationPattern.test(intent.conversation_id)) &&
    identifierPattern.test(intent.delivery_key),
    'NATIVE_ADMISSION_RECOVERY_MISMATCH',
  );
  const digest = await sha256(`flue-submission-key\n${agent}\n${intent.conversation_id}\n${intent.delivery_key}`);
  return `sub_ik_${digest.slice(7, 39)}`;
}

/** Read the original durable payload; a missing or incomplete admission never becomes a new one. */
export async function recoverFlueAdmission(
  agent: string,
  sql: Pick<SqlStorage, 'exec'>,
  raw: NativeAdmissionLookup,
  instanceInfo: () => Promise<{ exists?: boolean; uid?: string }>,
): Promise<NativeDispatchReceipt | null> {
  const intent = v.parse(lookupSchema, raw);
  const submissionId = await keyedSubmissionId(agent, intent);
  const rows = Array.from(sql.exec<{ kind: string; payload: string; accepted_at: number; canonical_ready_at: number | null }>(
    'SELECT kind, payload, accepted_at, canonical_ready_at FROM flue_agent_submissions WHERE submission_id = ?', submissionId,
  ));
  if (rows.length === 0) return null;
  requireCondition(rows.length === 1, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  const row = rows[0];
  requireCondition(row.kind === 'dispatch', 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  // Flue has not issued a receipt before the original conversation is materialized.
  if (row.canonical_ready_at === null) return null;
  requireCondition(Number.isSafeInteger(row.accepted_at) && row.accepted_at >= 0 &&
    Number.isSafeInteger(row.canonical_ready_at) && row.canonical_ready_at >= row.accepted_at,
    'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  // A ready marker that is not a real timestamp at or after acceptance is
  // a corrupt row, not materialization evidence: it must refuse like every
  // other crossed identity below instead of issuing the receipt.
  requireCondition(Number.isSafeInteger(row.canonical_ready_at) &&
    Number.isSafeInteger(row.accepted_at) &&
    row.canonical_ready_at >= row.accepted_at, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  let input: unknown;
  try { input = JSON.parse(row.payload); }
  catch { throw new Error('NATIVE_ADMISSION_RECOVERY_MISMATCH'); }
  const dispatch = input as { kind?: unknown; submissionId?: unknown; agent?: unknown; id?: unknown; initialData?: { binding_ref?: unknown; binding_hash?: unknown }; acceptedAt?: unknown } | null;
  requireCondition(dispatch?.kind === 'dispatch' && dispatch.submissionId === submissionId &&
    dispatch.agent === agent && dispatch.id === intent.conversation_id &&
    dispatch.initialData?.binding_ref === intent.binding_ref &&
    dispatch.initialData?.binding_hash === intent.binding_hash &&
    typeof dispatch.acceptedAt === 'string' && Date.parse(dispatch.acceptedAt) === row.accepted_at, 'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  const instance = await instanceInfo();
  // instanceInfo reads a JSON body from the Flue route: a null or
  // non-object body is a mismatched admission, not a TypeError from
  // reading .exists off it.
  requireCondition(
    instance !== null && typeof instance === 'object' && instance.exists === true,
    'NATIVE_ADMISSION_RECOVERY_MISMATCH');
  return v.parse(receiptSchema, { submissionId, acceptedAt: dispatch.acceptedAt, uid: instance.uid, deduplicated: true });
}
