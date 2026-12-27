import * as v from 'valibot';

export const RUNTIME_VERSION = 'spawn.backroom-flue.v1' as const;
export const WIRE_PROTOCOL = 'spawn.openrouter-flue-chat.v1' as const;
export const TOOL_VERSION = 'spawn.native-tools.v1' as const;
export const PROVIDER_ID = 'native-openrouter' as const;
export const MODEL_ID = 'synthetic-native-conformance' as const;
export const SUMMARY_MODEL_ID = 'synthetic-native-compaction' as const;
export const MAX_WIRE_BYTES = 131_072;
export const MAX_RESPONSE_BYTES = 262_144;

const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const time = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));

function isRealCalendarTimestamp(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

// valibot's isoTimestamp also admits offsets such as `+00` or ` +00:00` that
// Date.parse cannot read (NaN), so an acceptedAt in that form would pass the
// schema yet be unusable by any consumer comparing it as an instant (the
// monid contracts already refuse the same forms). Require a finite parse.
export function isReadableTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

const preferenceHash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
export const workPreferenceSchema = v.strictObject({
  version: v.literal('spawn.accepted-work-preference.v1'), selectionId: identifier, releaseId: identifier, operationId: identifier,
  manifestSha256: preferenceHash, revisionBindingDigest: preferenceHash, objectSha256: preferenceHash,
  source: v.strictObject({ ownerId: identifier, projectId: identifier, roomId: preferenceHash }),
  recipient: v.strictObject({ ownerId: identifier, projectId: identifier, audienceId: identifier }), childId: identifier,
  acceptedRevision: preferenceHash, reviewReceipt: preferenceHash, acceptanceReceipt: preferenceHash, authorityReceipt: preferenceHash,
});
export type AcceptedWorkPreference = v.InferOutput<typeof workPreferenceSchema>;

/** Version of the optional external-tool requests (Monid program M09). */
export const EXTERNAL_TOOLS_VERSION = 'spawn.native-external-tools.v1' as const;
/**
 * Present only when the host offers external tools for this command. It fixes the
 * stage, so the model cannot name another. An unknown version is refused.
 */
export const externalToolsSchema = v.strictObject({
  version: v.literal(EXTERNAL_TOOLS_VERSION), stage_id: identifier, workflow_revision: digest,
});
export type NativeExternalTools = v.InferOutput<typeof externalToolsSchema>;

/** Version of the optional requests to the room's own computer. */
export const NATIVE_COMPUTER_TOOLS_VERSION = 'spawn.native-computer-tools.v1' as const;
/** Present only when the host offers the room's computer for this command, and says whether the agent may use it or only look. */
export const computerToolsSchema = v.strictObject({ version: v.literal(NATIVE_COMPUTER_TOOLS_VERSION), access: v.picklist(['read', 'use']) });
export type NativeComputerTools = v.InferOutput<typeof computerToolsSchema>;

export const bindingSchema = v.strictObject({
  version: v.literal('spawn.native-runtime-binding.v1'),
  binding_ref: identifier,
  tenant_id: identifier,
  room_id: identifier,
  work_id: identifier,
  command_id: identifier,
  actor_id: identifier,
  authority_ref: identifier,
  accepted_plan_hash: digest,
  accepted_quote_hash: digest,
  budget_root_id: identifier,
  runtime_version: v.literal(RUNTIME_VERSION),
  tool_version: v.literal(TOOL_VERSION),
  transport: v.literal('synthetic'),
  gateway_protocol: v.literal(WIRE_PROTOCOL),
  model_id: v.literal(MODEL_ID),
  max_output_tokens: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(2048)),
  deadline_ms: time,
  // The message is the dispatched work command: for new dispatch it must
  // render as a task and have a UTF-8 encoding. Blank-rendering means
  // nothing remains once default-ignorable code points, white space, C0/C1
  // controls, lone nonspacing/enclosing combining marks (Mn/Me, which have
  // no base character to render on), the braille blank U+2800, the
  // invisible format controls outside Default_Ignorable (interlinear
  // annotation anchors U+FFF9-U+FFFB, Egyptian format controls
  // U+13430-U+1343F), and the glyph-less noncharacter and
  // object-replacement (U+FFFC) code points protocol/src/api/visibleText.ts
  // counts as blank-rendering are removed.
  message: v.pipe(v.string(), v.minLength(1), v.maxLength(32_768),
    v.check(value => value.isWellFormed() &&
      value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\p{Co}\u2800\uFFF9-\uFFFB\u{13430}-\u{1343F}\p{Noncharacter_Code_Point}\uFFFC]/gu, '').length > 0)),
  work_preference: v.optional(workPreferenceSchema),
  external_tools: v.optional(externalToolsSchema),
  computer_tools: v.optional(computerToolsSchema),
});
export type NativeWorkBinding = v.InferOutput<typeof bindingSchema>;
// Retained (already-admitted) bindings were accepted under the previous
// length-only text rule. Read/abort must keep working for them after
// upgrade -- with identity/receipt checks intact and the stored command
// and its hash unchanged -- so the retained schema restores that rule for
// the message only. New dispatch always uses bindingSchema above.
export const retainedBindingSchema = v.strictObject({
  ...bindingSchema.entries,
  message: v.pipe(v.string(), v.minLength(1), v.maxLength(32_768)),
});

export interface NativeDispatchIntent {
  binding_ref: string;
  binding_hash: string;
  runtime_version: typeof RUNTIME_VERSION;
  conversation_id: string;
  delivery_key: string;
}
export const receiptSchema = v.strictObject({
  submissionId: identifier,
  acceptedAt: v.pipe(v.string(), v.isoTimestamp(), v.check(isRealCalendarTimestamp, 'INVALID_RECEIPT_TIMESTAMP'),
    v.check(isReadableTimestamp, 'INVALID_RECEIPT_TIMESTAMP')),
  uid: identifier,
  deduplicated: v.optional(v.boolean()),
});
export type NativeDispatchReceipt = v.InferOutput<typeof receiptSchema>;

export interface NativeModelRequest {
  protocol: typeof WIRE_PROTOCOL;
  binding_ref: string;
  binding_hash: string;
  work_id: string;
  command_id: string;
  call_site: string;
  request_key: string;
  wire_text: string;
  wire_sha256: string;
  wire_bytes: number;
  deadline_ms: number;
}

const original = {
  protocol: v.literal(WIRE_PROTOCOL),
  request_key: digest,
  wire_sha256: digest,
  operation_id: identifier,
  operation_ordinal: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER)),
  hold_ref: identifier,
};
export const modelResultSchema = v.variant('state', [
  v.strictObject({
    ...original,
    state: v.literal('recorded'),
    provenance: v.literal('synthetic'),
    http_status: v.pipe(v.number(), v.integer(), v.minValue(100), v.maxValue(599)),
    response_text: v.pipe(v.string(), v.maxLength(MAX_RESPONSE_BYTES)),
    response_sha256: digest,
    provider_request_id: identifier,
    receipt_ref: identifier,
    cost_micro_usd: v.pipe(v.string(), v.regex(/^(0|[1-9][0-9]{0,15})$/)),
    accounting: v.picklist(['settled', 'held']),
  }),
  v.strictObject({ ...original, state: v.literal('unknown'), accounting: v.literal('held') }),
]);
export type NativeModelResult = v.InferOutput<typeof modelResultSchema>;

/** One external-tool call. The host derives room, actor and owner from the binding. */
export interface NativeExternalToolRequest {
  binding_ref: string;
  binding_hash: string;
  /** Names this call only. What makes two paid requests the same is their content. */
  call_id: string;
  external_tools: NativeExternalTools;
  request: unknown;
}

/** One call to the room's computer. The host derives room and actor from the binding. */
export interface NativeComputerToolRequest {
  binding_ref: string;
  binding_hash: string;
  /** Names this call only. What makes two acts the same is the request's own key. */
  call_id: string;
  computer_tools: NativeComputerTools;
  request: unknown;
}

export interface NativeToolRequest {
  binding_ref: string;
  binding_hash: string;
  operation_id: string;
  tool_version: typeof TOOL_VERSION;
  evidence_ref: string;
}
// Tool and summary text is replayed to the funded model over the UTF-8
// wire, so it must have a UTF-8 encoding: TextEncoder replaces a lone
// surrogate with U+FFFD, and distinct evidence texts differing only in
// lone-surrogate code units would reach the model as the same bytes the
// wire hash was not taken over -- the same refusal sha256() and the
// binding message already apply. Empty or blank-rendering evidence stays
// valid; only text that cannot survive encoding is refused.
const replayableText = v.pipe(v.string(), v.maxLength(32_768),
  v.check(value => value.isWellFormed()));
export const toolResultSchema = v.strictObject({
  version: v.literal('spawn.native-read-result.v1'),
  operation_id: identifier,
  evidence_ref: identifier,
  text: replayableText,
});
export type NativeReadResult = v.InferOutput<typeof toolResultSchema>;
export const summaryResultSchema = v.strictObject({
  version: v.literal('spawn.native-summary-result.v1'),
  operation_id: identifier,
  text: replayableText,
});

/** Implemented by native authority, never by Flue's telemetry or token counter. */
export interface NativeAuthority {
  resolveWork(bindingRef: string, action: 'dispatch' | 'read' | 'abort'): Promise<unknown>;
  prepareDispatch(intent: NativeDispatchIntent): Promise<void>;
  recordAdmission(intent: NativeDispatchIntent, receipt: NativeDispatchReceipt): Promise<void>;
  readAdmission(bindingRef: string): Promise<unknown>;
  resolveConversation(conversationId: string): Promise<unknown>;
  executeModel(request: NativeModelRequest): Promise<unknown>;
  executeTool(request: NativeToolRequest): Promise<unknown>;
  /** Optional. Required only for a binding with `external_tools`. The host keeps the original. */
  executeExternalTool?(request: NativeExternalToolRequest): Promise<unknown>;
  /** Optional. Required only for a binding with `computer_tools`. */
  executeComputerTool?(request: NativeComputerToolRequest): Promise<unknown>;
  /** Each preference method must preserve its ordinary operation's grants and original identity.
   * Prepare atomically pins this exact binding/pin per work command, checks current recipient acceptance,
   * disclosure destination, retrieval purpose, epoch, correction and expiry before releasing the UTF-8 text.
   * Re-check those permissions at each effect or disclosure, including retries. An installed host that
   * cannot fence an effect must refuse it. Previously accepted plaintext is not a new grant. */
  preparePreferenceDispatch?(intent: NativeDispatchIntent, pin: AcceptedWorkPreference): Promise<string>;
  executePreferenceModel?(request: NativeModelRequest, pin: AcceptedWorkPreference): Promise<unknown>;
  executePreferenceTool?(request: NativeToolRequest, pin: AcceptedWorkPreference): Promise<unknown>;
  readPreferenceAdmission?(intent: NativeDispatchIntent, pin: AcceptedWorkPreference): Promise<unknown>;
  stop(bindingRef: string): Promise<void>;
}

export function requireCondition(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}

export function nativeConversationError(value: unknown, fallbackCode: string): Error {
  try {
    if (value instanceof Error) {
      const message = value.message;
      if (typeof message === 'string' && message.startsWith('NATIVE_')) return value;
    }
  } catch {
    // Error inspection can itself throw when the conversation provider supplies the value.
  }
  return new Error(fallbackCode);
}

/**
 * Terminal provider catches turn a failure into a stream error event, so
 * extracting its code must never throw: a hostile rejection value (a
 * revoked Proxy, a throwing message getter) escaping the catch would
 * leave the turn unsettled forever. Inspect the value once, guarded, and
 * fall back to the provider's failure code when inspection itself fails.
 */
export function nativeErrorCode(value: unknown, fallbackCode: string): string {
  try {
    if (value instanceof Error) {
      const message = value.message;
      if (typeof message === 'string' && /^NATIVE_[A-Z_]+$/.test(message)) return message;
    }
  } catch {
    // Error inspection can itself throw; the fallback is the settlement.
  }
  return fallbackCode;
}

/**
 * Guarded abort preflight shared by every provider boundary: the signal is
 * caller-supplied, so a throwing `aborted` getter counts as aborted instead
 * of escaping as a raw error before the guarded helpers are reached.
 */
export function signalAborted(signal?: AbortSignal): boolean {
  try {
    return signal?.aborted === true;
  } catch {
    return true;
  }
}

export function interruptible<T>(
  pending: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
  codes: { aborted: string; deadlineExceeded: string } = {
    aborted: 'NATIVE_MODEL_ABORTED',
    deadlineExceeded: 'NATIVE_MODEL_DEADLINE_EXCEEDED',
  },
): Promise<T> {
  // The signal is caller-supplied: a broken stand-in whose aborted getter or
  // listener registration throws must fail closed as an abort, never throw
  // out of a promise callback and leave the turn unsettled.
  if (signalAborted(signal)) {
    void pending.catch(() => {});
    return Promise.reject(new Error(codes.aborted));
  }
  if (!Number.isFinite(deadline) || deadline <= Date.now()) {
    void pending.catch(() => {});
    return Promise.reject(new Error(codes.deadlineExceeded));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        signal?.removeEventListener('abort', abort);
      } catch {
        // Listener cleanup must not prevent settlement.
      }
      complete();
    };
    const abort = () => finish(() => reject(new Error(codes.aborted)));
    // Deadlines can be minutes out, so cap each timer arm at 60s and re-arm
    // instead of rejecting when the first arm fires before the deadline.
    const arm = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish(() => reject(new Error(codes.deadlineExceeded)));
        return;
      }
      timer = setTimeout(arm, Math.min(60_000, remaining));
    };
    arm();
    try {
      signal?.addEventListener('abort', abort, { once: true });
      // Registration itself can make the abort visible without invoking
      // the listener (a caller-supplied stand-in); recheck so the turn
      // settles as aborted instead of waiting out the deadline.
      if (signalAborted(signal)) abort();
    } catch {
      finish(() => reject(new Error(codes.aborted)));
    }
    // arm() can settle synchronously when the deadline passes between the
    // deadline pre-check and its own clock read; finish() then ran before this
    // listener existed, so its cleanup missed it. Remove it here instead.
    if (settled) {
      clearTimeout(timer);
      try {
        signal?.removeEventListener('abort', abort);
      } catch {
        // Listener cleanup must not prevent settlement.
      }
    }
    pending.then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(error)),
    );
  });
}

// The budget bounds the encoded output, so charge a string at its JSON
// escaped length, not its raw length: a control character encodes as six
// characters (\u0000), so charging raw length let an escaped payload
// materialize roughly six times the budget. Count without materializing
// the escaped form first.
function jsonStringLength(value: string): number {
  let length = 2; // the surrounding quotes
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22 || code === 0x5c || code === 0x08 || code === 0x09 ||
        code === 0x0a || code === 0x0c || code === 0x0d) length += 2;
    else if (code < 0x20) length += 6;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { length += 2; i++; }
      else length += 6; // a lone surrogate encodes as \udXXX
    } else if (code >= 0xdc00 && code <= 0xdfff) length += 6;
    else length += 1;
  }
  return length;
}

export function canonicalJson(input: unknown): string {
  // Depth alone does not bound expansion: a shared-object DAG (the same child
  // referenced from both keys, ~20 levels deep) or an array repeating one long
  // string expands to tens/hundreds of millions of output characters from a
  // tiny in-memory graph, and callers only size-check the finished string
  // (wire bytes, selector, tool arguments). Charge every visited node plus
  // every string/key character against one budget well above the largest
  // legitimate input (a research binding basis is ~164k characters) and fail
  // closed before materializing the expansion.
  let budget = 1_000_000;
  const charge = (units: number) => {
    budget -= units;
    requireCondition(budget >= 0, 'NATIVE_JSON_TOO_LARGE');
  };
  const encode = (value: unknown, depth: number): string => {
    requireCondition(depth <= 32, 'NATIVE_JSON_DEPTH');
    charge(1);
    if (typeof value === 'string') charge(jsonStringLength(value));
    else if (value === null || typeof value === 'boolean' || typeof value === 'number') charge(JSON.stringify(value).length);
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') {
      requireCondition(Number.isFinite(value), 'NATIVE_JSON_NUMBER');
      // -0 stringifies as "0", so on the wire it is the same request as 0
      // and correctly shares canonical arguments and request_key.
      // Normalise it explicitly instead of refusing: replayed model
      // tool-call arguments can legitimately contain -0.
      return JSON.stringify(Object.is(value, -0) ? 0 : value);
    }
    if (Array.isArray(value)) {
      requireCondition(Reflect.ownKeys(value).length === value.length + 1, 'NATIVE_JSON_OBJECT');
      // The per-node charge covers one bracket; charge the other bracket
      // and the commas before encoding children, so an array of empty
      // arrays cannot materialize past the output budget on punctuation.
      charge(1 + Math.max(0, value.length - 1));
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        requireCondition(descriptor && descriptor.enumerable, 'NATIVE_JSON_OBJECT');
        requireCondition('value' in descriptor, 'NATIVE_JSON_ACCESSOR');
        items.push(encode(descriptor.value, depth + 1));
      }
      return `[${items.join(',')}]`;
    }
    requireCondition(value && typeof value === 'object' &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'NATIVE_JSON_OBJECT');
    requireCondition(Object.getOwnPropertySymbols(value).length === 0, 'NATIVE_JSON_OBJECT');
    const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
    requireCondition(entries.every(([, descriptor]) => 'value' in descriptor), 'NATIVE_JSON_ACCESSOR');
    requireCondition(entries.every(([, descriptor]) => descriptor.enumerable), 'NATIVE_JSON_OBJECT');
    const visibleEntries = entries.filter(([, descriptor]) => descriptor.value !== undefined);
    // As with arrays, charge the second brace and the commas up front;
    // keys and colons are charged below as each entry is encoded.
    charge(1 + Math.max(0, visibleEntries.length - 1));
    return `{${visibleEntries
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, descriptor]) => { charge(jsonStringLength(key) + 1); return `${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`; })
      .join(',')}}`;
  };
  return encode(input, 0);
}

export async function sha256(text: string): Promise<string> {
  // TextEncoder replaces lone surrogates with U+FFFD, so distinct strings
  // would hash alike; refuse text that has no UTF-8 encoding.
  requireCondition(typeof text === 'string' && text.isWellFormed(), 'NATIVE_HASH_TEXT_INVALID');
  const bytes = new TextEncoder().encode(text);
  return 'sha256:' + Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function bindingIdentity(binding: NativeWorkBinding): Promise<NativeDispatchIntent> {
  const identity = await sha256(canonicalJson({
    tenant_id: binding.tenant_id, room_id: binding.room_id, work_id: binding.work_id,
    command_id: binding.command_id, actor_id: binding.actor_id, runtime_version: binding.runtime_version,
  }));
  return {
    binding_ref: binding.binding_ref,
    binding_hash: await sha256(canonicalJson(binding)),
    runtime_version: RUNTIME_VERSION,
    conversation_id: `native_${identity.slice(7)}`,
    delivery_key: `command_${identity.slice(7)}`,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snapshotOwnDataObject(value: unknown): Record<string, unknown> {
  let ownKeys: Array<string | symbol>;
  try {
    requireCondition(isPlainObject(value), 'NATIVE_BINDING_INVALID');
    ownKeys = Reflect.ownKeys(value);
  } catch (error) {
    if (nativeErrorCode(error, '') === 'NATIVE_BINDING_INVALID') throw error;
    throw new Error('NATIVE_BINDING_INVALID');
  }
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of ownKeys) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new Error('NATIVE_BINDING_INVALID');
    }
    // Workers RPC adds a non-enumerable disposer to every object it returns.
    if (key === Symbol.dispose && desc?.enumerable === false) continue;
    requireCondition(typeof key === 'string', 'NATIVE_BINDING_INVALID');
    requireCondition(desc !== undefined && desc.enumerable && 'value' in desc, 'NATIVE_BINDING_INVALID');
    copy[key] = desc.value;
  }
  return copy;
}

export function parseBinding(raw: unknown, bindingRef?: string): NativeWorkBinding {
  return parseBindingWithSchema(raw, bindingRef, bindingSchema);
}

/** Parse an already-admitted binding for retained read/abort (see retainedBindingSchema). */
export function parseRetainedBinding(raw: unknown, bindingRef?: string): NativeWorkBinding {
  return parseBindingWithSchema(raw, bindingRef, retainedBindingSchema);
}

function parseBindingWithSchema(
  raw: unknown, bindingRef: string | undefined,
  schema: typeof bindingSchema | typeof retainedBindingSchema,
): NativeWorkBinding {
  // valibot reads inherited fields and getters, so snapshot own enumerable data descriptors
  // into null-prototype objects before schema validation, matching parseResearchBinding.
  const ownBinding = snapshotOwnDataObject(raw);
  if (Object.prototype.hasOwnProperty.call(ownBinding, 'work_preference') && ownBinding.work_preference !== undefined) {
    const ownPref = snapshotOwnDataObject(ownBinding.work_preference);
    requireCondition(Object.prototype.hasOwnProperty.call(ownPref, 'source'), 'NATIVE_BINDING_INVALID');
    requireCondition(Object.prototype.hasOwnProperty.call(ownPref, 'recipient'), 'NATIVE_BINDING_INVALID');
    ownPref.source = snapshotOwnDataObject(ownPref.source);
    ownPref.recipient = snapshotOwnDataObject(ownPref.recipient);
    ownBinding.work_preference = ownPref;
  }
  // A schema-invalid binding is the same failure class as the snapshot
  // refusals above: report the typed code, not a raw ValibotError.
  const parsed = v.safeParse(schema, ownBinding);
  requireCondition(parsed.success, 'NATIVE_BINDING_INVALID');
  const binding = parsed.output;
  requireCondition(bindingRef === undefined || binding.binding_ref === bindingRef, 'NATIVE_BINDING_MISMATCH');
  return binding;
}
