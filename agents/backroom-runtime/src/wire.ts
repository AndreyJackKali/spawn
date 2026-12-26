import {
  getCurrentSystemPrompt,
  type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type Tool, type TranscriptContext,
} from '@earendil-works/pi-ai';
import {
  MAX_RESPONSE_BYTES, MAX_WIRE_BYTES, MODEL_ID, PROVIDER_ID, SUMMARY_MODEL_ID,
  WIRE_PROTOCOL, canonicalJson, requireCondition, sha256,
  type NativeModelRequest, type NativeWorkBinding,
} from './contracts.ts';

const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function readOwnData(obj: object, key: string, code: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(code);
  }
  requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, code);
  return desc.value;
}

function readOptionalOwnData(obj: object, key: string, code: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw new Error(code);
  }
  if (desc === undefined) return undefined;
  requireCondition('value' in desc && desc.enumerable, code);
  return desc.value;
}

// The model is caller-supplied: pi-ai forwards whatever the caller passes to
// stream, so a revoked Proxy or a throwing getter must fail the
// qualification gate with NATIVE_MODEL_NOT_QUALIFIED, not surface a raw
// TypeError that the provider would reclassify as NATIVE_PROVIDER_FAILED.
// Each field is read once, and the snapshot is reused below, so an unstable
// getter cannot change the model between the gate and the wire text.
function safeModelField(model: unknown, key: 'provider' | 'api' | 'id' | 'contextWindow'): unknown {
  try {
    if (model === null || typeof model !== 'object') return undefined;
    return (model as { provider?: unknown; api?: unknown; id?: unknown; contextWindow?: unknown })[key];
  } catch {
    return undefined;
  }
}

function readDenseParts(content: unknown, code: string): unknown[] {
  try {
    requireCondition(Array.isArray(content), code);
    const len = content.length;
    const items: unknown[] = [];
    for (let i = 0; i < len; i++) {
      const desc = Object.getOwnPropertyDescriptor(content, String(i));
      requireCondition(desc !== undefined && 'value' in desc && desc.enumerable, code);
      items.push(desc.value);
    }
    return items;
  } catch (error) {
    if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error(code);
  }
}

// The finished wire text is capped at MAX_WIRE_BYTES, but that check runs
// after every message has been joined and canonicalized. Repeated references
// to one long string (shared message/part objects) expand far beyond the
// in-memory graph before the check sees them: 5,000 messages sharing a
// 100k string materialize ~500M characters. Charge each retained text piece
// (plus a separator/overhead allowance) against the wire cap as it is read,
// so an over-cap request is refused before the expansion is built. A text
// piece contributes at least its UTF-16 length to the wire bytes, so this
// never refuses a request the byte check would have accepted.
class WireBudget {
  private used = 0;
  charge(units: number): void {
    this.used += units;
    requireCondition(this.used <= MAX_WIRE_BYTES, 'NATIVE_REQUEST_TOO_LARGE');
  }
}

function textContent(content: string | readonly { type: string; text?: string }[],
  budget: WireBudget): string {
  if (typeof content === 'string') {
    budget.charge(content.length);
    return content;
  }
  const parts = readDenseParts(content, 'NATIVE_TEXT_CONTENT_REQUIRED');
  const texts: string[] = [];
  for (const part of parts) {
    requireCondition(part !== null && typeof part === 'object' && !Array.isArray(part),
      'NATIVE_TEXT_CONTENT_REQUIRED');
    const typeDesc = Object.getOwnPropertyDescriptor(part, 'type');
    const textDesc = Object.getOwnPropertyDescriptor(part, 'text');
    requireCondition(typeDesc !== undefined && 'value' in typeDesc && typeDesc.value === 'text' &&
      textDesc !== undefined && 'value' in textDesc && typeof textDesc.value === 'string',
    'NATIVE_TEXT_CONTENT_REQUIRED');
    budget.charge(textDesc.value.length + (texts.length ? 1 : 0));
    texts.push(textDesc.value);
  }
  return texts.join('\n');
}

// Provider bodies and tool arguments are untrusted wire data. A malformed JSON
// payload must fail with the same contract error as any other invalid response,
// not surface a raw SyntaxError that bypasses the native failure taxonomy.
// Duplicate object keys fail the same way at any depth: JSON.parse keeps only
// the last duplicate, so a body naming "model" (or a nested usage count, or a
// tool argument) twice would validate as the second value while a reader that
// keeps the first sees a different response. Same guard the Monid registry
// restore applies in monid-endpoint-registry.ts.
function parseWireJson(text: string, code: string): any {
  let value: any;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(code);
  }
  const stack: Array<{ object: boolean; keys?: Set<string>; expectingKey?: boolean }> = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top?.object && top.expectingKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        requireCondition(!top.keys?.has(key), code);
        top.keys?.add(key);
        top.expectingKey = false;
      }
      i = end;
    } else if (ch === '{') stack.push({ object: true, keys: new Set(), expectingKey: true });
    else if (ch === '[') stack.push({ object: false });
    else if (ch === '}' || ch === ']') stack.pop();
    else if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.object) top.expectingKey = true;
    }
  }
  return value;
}

function readSystemSections(rawSections: unknown, code: string): Record<string, string | null> | undefined {
  if (rawSections === undefined) return undefined;
  requireCondition(rawSections !== null && typeof rawSections === 'object' && !Array.isArray(rawSections), code);
  const sections: Record<string, string | null> = Object.create(null);
  for (const key of Object.keys(rawSections)) {
    const desc = Object.getOwnPropertyDescriptor(rawSections, key);
    requireCondition(
      desc !== undefined && 'value' in desc && desc.enumerable && (desc.value === null || typeof desc.value === 'string'),
      code,
    );
    sections[key] = desc.value;
  }
  return sections;
}

export async function prepareModelRequest(binding: NativeWorkBinding, bindingHash: string,
  callSite: string, model: Model<Api>, context: TranscriptContext,
  options?: SimpleStreamOptions): Promise<NativeModelRequest> {
  const modelProvider = safeModelField(model, 'provider');
  const modelApi = safeModelField(model, 'api');
  const modelId = safeModelField(model, 'id');
  // Array.isArray on a revoked Proxy throws, so the whole shape check runs
  // inside the guard: any hostile read fails as not-qualified.
  let modelQualified = false;
  try {
    modelQualified = model !== null && typeof model === 'object' && !Array.isArray(model) &&
      modelProvider === PROVIDER_ID && modelApi === WIRE_PROTOCOL &&
      (modelId === MODEL_ID || modelId === SUMMARY_MODEL_ID);
  } catch {
    modelQualified = false;
  }
  requireCondition(modelQualified, 'NATIVE_MODEL_NOT_QUALIFIED');
  // Options are caller-supplied like the model: read each wire field once, so
  // an unstable getter cannot pass the checks below and then put a different
  // value on the wire, and a revoked Proxy or throwing getter fails as
  // not-qualified instead of a raw TypeError.
  let maxTokens: unknown;
  let temperature: unknown;
  let toolChoice: unknown;
  try {
    requireCondition(options === undefined || (options !== null && typeof options === 'object' && !Array.isArray(options)),
      'NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED');
    const opts = options as (SimpleStreamOptions & {
      onProviderStreamEvent?: unknown;
      metadata?: unknown;
      thinkingBudgets?: unknown;
    }) | undefined;
    requireCondition(opts?.apiKey === undefined && opts?.fetch === undefined && opts?.env === undefined &&
      opts?.headers === undefined && opts?.onPayload === undefined && opts?.onResponse === undefined &&
      opts?.onProviderStreamEvent === undefined && opts?.samplingParams === undefined &&
      opts?.reasoning === undefined && opts?.deferred === undefined && opts?.metadata === undefined &&
      opts?.thinkingBudgets === undefined, 'NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED');
    maxTokens = opts?.maxTokens;
    temperature = opts?.temperature;
    toolChoice = opts?.toolChoice;
  } catch {
    throw new Error('NATIVE_PROVIDER_OVERRIDE_NOT_QUALIFIED');
  }
  requireCondition(maxTokens === undefined ||
    (Number.isSafeInteger(maxTokens) && (maxTokens as number) > 0), 'NATIVE_TOKEN_LIMIT_INVALID');
  requireCondition(temperature === undefined ||
    (Number.isFinite(temperature) && (temperature as number) >= 0 && (temperature as number) <= 2),
  'NATIVE_TEMPERATURE_INVALID');
  requireCondition(toolChoice === undefined || toolChoice === 'auto' || toolChoice === 'none',
    'NATIVE_TOOL_CHOICE_INVALID');
  requireCondition(context !== null && typeof context === 'object' && !Array.isArray(context),
    'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
  let rawMessages: unknown;
  try {
    rawMessages = context.messages;
  } catch {
    throw new Error('NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
  }
  const snapshotMessages = readDenseParts(rawMessages, 'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED') as TranscriptContext['messages'];
  const roles: unknown[] = [];
  for (const item of snapshotMessages) {
    try {
      requireCondition(item !== null && typeof item === 'object' && !Array.isArray(item),
        'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
    } catch (error) {
      if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
      throw new Error('NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
    }
    roles.push(readOwnData(item, 'role', 'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED'));
  }
  const budget = new WireBudget();
  const systemMessages: TranscriptContext['messages'] = [];
  for (let i = 0; i < snapshotMessages.length; i++) {
    if (roles[i] !== 'system') continue;
    const message = snapshotMessages[i];
    let text: string;
    let sections: Record<string, string | null> | undefined;
    let ts: unknown;
    try {
      text = textContent((message as { content: unknown }).content as string | readonly { type: string; text?: string }[], budget);
      sections = readSystemSections((message as { sections?: unknown }).sections, 'NATIVE_TEXT_CONTENT_REQUIRED');
      ts = (message as { timestamp?: unknown }).timestamp;
    } catch (error) {
      if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
      throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
    }
    systemMessages.push({
      role: 'system',
      content: text,
      ...(sections !== undefined ? { sections } : {}),
      timestamp: typeof ts === 'number' ? ts : 0,
    });
  }
  // Preserve Pi's ordered tool additions and removals, keeping the selected
  // name as the map key so serialization never reads it from the tool again.
  // The replay reads toolsAdded/toolsRemoved the way every other
  // caller-supplied list in this file is read: dense own-data arrays,
  // keyed by the snapshotted role. Raw iteration let a hostile iterable
  // yield tools without bound, each retained in the map before any budget
  // charge. Each name is read once and kept as the map key.
  const currentTools = new Map<string, Tool>();
  try {
    for (let i = 0; i < snapshotMessages.length; i++) {
      if (roles[i] !== 'system') continue;
      const message = snapshotMessages[i] as object;
      const removedRaw = readOptionalOwnData(message, 'toolsRemoved', 'NATIVE_TOOL_PARAMETERS_INVALID');
      const addedRaw = readOptionalOwnData(message, 'toolsAdded', 'NATIVE_TOOL_PARAMETERS_INVALID');
      for (const removed of removedRaw === undefined ? []
        : readDenseParts(removedRaw, 'NATIVE_TOOL_PARAMETERS_INVALID')) {
        requireCondition(removed !== null && typeof removed === 'object' && !Array.isArray(removed),
          'NATIVE_TOOL_PARAMETERS_INVALID');
        // A malformed removal must not silently keep the tool it meant to
        // take off the wire: a non-array list, or an entry without a valid
        // tool name, deleted nothing and the tool stayed offered.
        const removedName = readOwnData(removed, 'name', 'NATIVE_TOOL_NAME_INVALID');
        requireCondition(typeof removedName === 'string' && TOOL_NAME_PATTERN.test(removedName),
          'NATIVE_TOOL_NAME_INVALID');
        currentTools.delete(removedName);
      }
      for (const tool of addedRaw === undefined ? []
        : readDenseParts(addedRaw, 'NATIVE_TOOL_PARAMETERS_INVALID')) {
        requireCondition(tool !== null && typeof tool === 'object' && !Array.isArray(tool),
          'NATIVE_TOOL_PARAMETERS_INVALID');
        const toolName = (tool as { name?: unknown }).name;
        requireCondition(typeof toolName === 'string', 'NATIVE_TOOL_PARAMETERS_INVALID');
        currentTools.set(toolName, tool as Tool);
      }
    }
  } catch (error) {
    if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error('NATIVE_TOOL_PARAMETERS_INVALID');
  }
  // Only the sections that survive replay reach the prompt (a later message
  // may replace or delete an earlier section), so charge the final values
  // before getCurrentSystemPrompt joins them.
  const finalSections = new Map<string, string>();
  for (const message of systemMessages) {
    const sections = (message as { sections?: Record<string, string | null> }).sections;
    if (!sections) continue;
    for (const [name, value] of Object.entries(sections)) {
      if (value === null) finalSections.delete(name);
      else finalSections.set(name, value);
    }
  }
  // Pi omits empty sections. Charge only their retained text here; the
  // final UTF-8 byte check also accounts for separators between sections.
  for (const value of finalSections.values()) budget.charge(value.length);
  let system: string;
  try {
    system = getCurrentSystemPrompt(systemMessages);
  } catch {
    throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
  }
  const messages: unknown[] = system ? [{ role: 'system', content: system }] : [];
  // Declared tool calls awaiting a result, by id, with the tool name each
  // call declared so a result can be checked against it.
  const declaredCalls = new Map<string, string>();
  for (let i = 0; i < snapshotMessages.length; i++) {
    const role = roles[i];
    const message = snapshotMessages[i];
    if (role === 'system') continue;
    if (role === 'user') {
      // Tool messages must immediately follow the assistant tool_calls turn
      // on the chat-completions wire; a user turn while a declared call is
      // still unanswered (interrupted tool, compaction cut) would dispatch
      // a request the gateway rejects, so refuse it locally.
      requireCondition(declaredCalls.size === 0, 'NATIVE_TOOL_CALL_ID_INVALID');
      let userText: string;
      try {
        const rawContent = readOwnData(message, 'content', 'NATIVE_TEXT_CONTENT_REQUIRED');
        userText = textContent(rawContent as string | readonly { type: string; text?: string }[], budget);
      } catch (error) {
        if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
        throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
      }
      budget.charge(27);
      messages.push({ role: 'user', content: userText });
    } else if (role === 'toolResult') {
      const toolCallId = readOwnData(message, 'toolCallId', 'NATIVE_TOOL_CALL_ID_INVALID');
      requireCondition(typeof toolCallId === 'string' && TOOL_CALL_ID_PATTERN.test(toolCallId),
        'NATIVE_TOOL_CALL_ID_INVALID');
      if (!declaredCalls.has(toolCallId)) continue;
      // The result must name the tool the declared call invoked; a result
      // for a different tool must not be replayed as this call's result.
      const toolName = readOwnData(message, 'toolName', 'NATIVE_TOOL_NAME_INVALID');
      requireCondition(typeof toolName === 'string' && toolName === declaredCalls.get(toolCallId),
        'NATIVE_TOOL_NAME_INVALID');
      // One declared call takes one result; a duplicate result for the same
      // id is an orphan, and the id may be declared again by a later turn.
      declaredCalls.delete(toolCallId);
      let toolText: string;
      try {
        const rawContent = readOwnData(message, 'content', 'NATIVE_TEXT_CONTENT_REQUIRED');
        toolText = textContent(rawContent as string | readonly { type: string; text?: string }[], budget);
      } catch (error) {
        if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
        throw new Error('NATIVE_TEXT_CONTENT_REQUIRED');
      }
      budget.charge(45 + toolCallId.length);
      messages.push({ role: 'tool', tool_call_id: toolCallId, content: toolText });
    } else if (role === 'assistant') {
      // A turn that ended in an error or an abort is not a reply. The provider
      // below records every refused call as such a turn with no content, and
      // pi-ai's own serializers leave these turns out of the next request.
      const stopReason = readOptionalOwnData(message, 'stopReason', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
      if (stopReason === 'error' || stopReason === 'aborted') continue;
      const rawContent = readOwnData(message, 'content', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
      const parts = readDenseParts(rawContent, 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
      const texts: string[] = [];
      const calls: { id: string; type: 'function'; function: { name: string; arguments: string } }[] = [];
      const callIds = new Set<string>();
      for (const part of parts) {
        let partType: unknown;
        try {
          requireCondition(part !== null && typeof part === 'object' && !Array.isArray(part),
            'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          const typeDesc = Object.getOwnPropertyDescriptor(part, 'type');
          requireCondition(typeDesc !== undefined && 'value' in typeDesc, 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          partType = typeDesc.value;
        } catch (error) {
          if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
          throw new Error('NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
        }
        if (partType === 'text') {
          const textVal = readOwnData(part, 'text', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          requireCondition(typeof textVal === 'string', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          budget.charge(textVal.length + (texts.length ? 1 : 0));
          texts.push(textVal);
        } else if (partType === 'toolCall') {
          const idVal = readOwnData(part, 'id', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          const nameVal = readOwnData(part, 'name', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          const argsVal = readOwnData(part, 'arguments', 'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          requireCondition(typeof idVal === 'string' && typeof nameVal === 'string',
            'NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
          requireCondition(TOOL_CALL_ID_PATTERN.test(idVal) && !callIds.has(idVal) && !declaredCalls.has(idVal),
            'NATIVE_TOOL_CALL_ID_INVALID');
          callIds.add(idVal);
          requireCondition(TOOL_NAME_PATTERN.test(nameVal), 'NATIVE_TOOL_NAME_INVALID');
          try {
            requireCondition(argsVal !== null && typeof argsVal === 'object' && !Array.isArray(argsVal),
              'NATIVE_TOOL_ARGUMENTS_INVALID');
          } catch (error) {
            if (error instanceof Error && /^NATIVE_[A-Z_]+$/.test(error.message)) throw error;
            throw new Error('NATIVE_TOOL_ARGUMENTS_INVALID');
          }
          let canonicalArgs: string;
          try {
            canonicalArgs = canonicalJson(argsVal);
          } catch {
            throw new Error('NATIVE_TOOL_ARGUMENTS_INVALID');
          }
          budget.charge(canonicalArgs.length + idVal.length + nameVal.length + 64);
          calls.push({
            id: idVal,
            type: 'function',
            function: { name: nameVal, arguments: canonicalArgs },
          });
        } else {
          throw new Error('NATIVE_REASONING_REPLAY_NOT_QUALIFIED');
        }
      }
      const text = texts.join('\n');
      // The chat-completions wire refuses an assistant message that has neither
      // content nor tool calls, so a turn with nothing to replay is left out.
      if (!text && !calls.length) continue;
      // Same wire rule as the user branch: no assistant turn may intervene
      // between a declared tool call and its result.
      requireCondition(declaredCalls.size === 0, 'NATIVE_TOOL_CALL_ID_INVALID');
      budget.charge(32);
      for (const call of calls) declaredCalls.set(call.id, call.function.name);
      messages.push({ role: 'assistant', content: text || null,
        ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      throw new Error('NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
    }
  }
  // Same wire rule at the end of the transcript: a declared call still
  // unanswered when the context ends (interrupted tool, compaction cut)
  // would dispatch a wire ending on the assistant tool_calls turn with no
  // tool message answering it, so refuse it locally too.
  requireCondition(declaredCalls.size === 0, 'NATIVE_TOOL_CALL_ID_INVALID');
  // Every funded call prompts with a non-system turn (the dispatched command,
  // a tool result, or the summary/compaction text). A system-only or empty
  // context has nothing for the model to answer and must not be dispatched
  // against the binding.
  requireCondition(messages.some(message =>
    (message as { role?: unknown }).role !== 'system'), 'NATIVE_MESSAGE_ROLE_NOT_QUALIFIED');
  const tools = Array.from(currentTools, ([name, tool]) => {
    requireCondition(typeof name === 'string' && TOOL_NAME_PATTERN.test(name), 'NATIVE_TOOL_NAME_INVALID');
    // The retained declaration is caller-supplied like the model and options
    // above: a throwing description/parameters getter (or a revoked Proxy)
    // must fail as invalid parameters, not escape raw for the provider to
    // reclassify as NATIVE_PROVIDER_FAILED. Canonicalize the parameters
    // here, once, and charge the encoded schema against the wire budget as
    // each tool is read: charging only name and description let every
    // retained schema expand into the wire text before the byte check saw
    // any of them.
    let description: string;
    let canonicalParameters: string;
    try {
      requireCondition(tool !== null && typeof tool === 'object' && !Array.isArray(tool),
        'NATIVE_TOOL_PARAMETERS_INVALID');
      const declared = tool as { description?: unknown; parameters?: unknown };
      const declaredDescription = declared.description;
      const declaredParameters = declared.parameters;
      requireCondition(typeof declaredDescription === 'string' &&
        declaredParameters !== null && typeof declaredParameters === 'object' &&
        !Array.isArray(declaredParameters),
      'NATIVE_TOOL_PARAMETERS_INVALID');
      description = declaredDescription;
      canonicalParameters = canonicalJson(declaredParameters);
    } catch (error) {
      // canonicalJson's own NATIVE_JSON_* refusals (NaN, an accessor, a
      // cycle in the schema) keep their pinned codes; only a hostile read
      // of the declaration itself maps to invalid parameters.
      if (error instanceof Error && /^NATIVE_JSON_[A-Z_]+$/.test(error.message)) throw error;
      throw new Error('NATIVE_TOOL_PARAMETERS_INVALID');
    }
    // Charge UTF-8 wire bytes, not UTF-16 units: canonicalJson keeps
    // multibyte characters unescaped, so a schema padded with "é" costs
    // twice its .length on the wire and charging units would let later
    // declarations be read before the budget trips.
    const encoder = new TextEncoder();
    budget.charge(encoder.encode(name).byteLength + encoder.encode(description).byteLength +
      encoder.encode(canonicalParameters).byteLength + 64);
    return { type: 'function',
      function: { name, description, parameters: JSON.parse(canonicalParameters) as unknown } };
  });
  const wireText = canonicalJson({ model: modelId, messages,
    max_tokens: Math.min(binding.max_output_tokens, (maxTokens as number | undefined) ?? binding.max_output_tokens),
    ...(temperature === undefined ? {} : { temperature }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
    stream: false, ...(tools.length ? { tools } : {}),
    provider: { allow_fallbacks: false },
  });
  const wireBytes = new TextEncoder().encode(wireText).byteLength;
  requireCondition(wireBytes <= MAX_WIRE_BYTES, 'NATIVE_REQUEST_TOO_LARGE');
  const wireHash = await sha256(wireText);
  const purpose = modelId === SUMMARY_MODEL_ID ? 'compaction' : 'agent';
  const semanticSite = `${callSite}/${purpose}`;
  return {
    protocol: WIRE_PROTOCOL, binding_ref: binding.binding_ref, binding_hash: bindingHash,
    work_id: binding.work_id, command_id: binding.command_id, call_site: semanticSite,
    request_key: await sha256(canonicalJson({ work: binding.work_id, command: binding.command_id,
      actor: binding.actor_id, call_site: semanticSite, wire_sha256: wireHash })),
    wire_text: wireText, wire_sha256: wireHash, wire_bytes: wireBytes, deadline_ms: binding.deadline_ms,
  };
}

export function assistantFromResponse(rawText: string, model: Model<Api>, httpStatus = 200): AssistantMessage {
  requireCondition(typeof rawText === 'string', 'NATIVE_RESPONSE_INVALID');
  requireCondition(new TextEncoder().encode(rawText).byteLength <= MAX_RESPONSE_BYTES, 'NATIVE_RESPONSE_TOO_LARGE');
  const modelId = safeModelField(model, 'id');
  const modelContextWindow = safeModelField(model, 'contextWindow');
  requireCondition(typeof modelId === 'string' && modelId.length > 0, 'NATIVE_RESPONSE_INVALID');
  const raw = parseWireJson(rawText, 'NATIVE_RESPONSE_INVALID');
  // OpenAI-compatible bodies name the overflow in a string `error.code`. OpenRouter,
  // the gateway this wire targets, puts the HTTP status in a numeric `error.code` and
  // the typed reason in `error.metadata.error_type`. Both are the same overflow.
  const overflow = raw?.error?.code === 'context_length_exceeded' ||
    (raw?.error?.code === 400 && raw.error.metadata?.error_type === 'context_length_exceeded');
  if (httpStatus === 400 && overflow) {
    const responseId = typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : undefined;
    requireCondition(Number.isSafeInteger(modelContextWindow), 'NATIVE_RESPONSE_INVALID');
    return { role: 'assistant', content: [], api: WIRE_PROTOCOL, provider: PROVIDER_ID, model: modelId,
      responseId, stopReason: 'error',
      errorMessage: `NATIVE_CONTEXT_LENGTH_EXCEEDED: maximum context length is ${modelContextWindow} tokens`,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: 0 };
  }
  requireCondition(Number.isInteger(httpStatus) && httpStatus >= 200 && httpStatus < 300, 'NATIVE_PROVIDER_REJECTED');
  requireCondition(raw && typeof raw === 'object' && !Array.isArray(raw) &&
    typeof raw.id === 'string' && raw.id.length > 0 &&
    raw.model === modelId && Array.isArray(raw.choices) && raw.choices.length === 1,
    'NATIVE_RESPONSE_INVALID');
  const choice = raw.choices[0];
  requireCondition(choice && typeof choice === 'object' && !Array.isArray(choice), 'NATIVE_RESPONSE_INVALID');
  const value = choice.message;
  requireCondition(value && typeof value === 'object' && !Array.isArray(value) && value.role === 'assistant' &&
    (value.content === null || typeof value.content === 'string') &&
    (value.refusal === undefined || value.refusal === null || typeof value.refusal === 'string'),
  'NATIVE_RESPONSE_INVALID');
  // A model that refuses answers with content null and the refusal in its
  // own field (the chat-completions shape this wire targets). Reading only
  // content turned that recorded, paid-for reply into an empty assistant
  // turn with stopReason stop, so the caller saw the model say nothing.
  // The refusal is the assistant's text; keep it, after any content.
  // Recorded reply text is replayed to the model over the UTF-8 wire, so
  // it must have a UTF-8 encoding: a lone surrogate (a JSON "\ud800"
  // escape) collapses to U+FFFD when encoded, and distinct replies
  // differing only in lone-surrogate code units would reach the model as
  // the same bytes -- the refusal tool/summary text and sha256() apply.
  requireCondition([value.content, value.refusal].every(
    text => typeof text !== 'string' || text.isWellFormed()), 'NATIVE_RESPONSE_INVALID');
  const texts = [value.content, value.refusal].filter(
    (text): text is string => typeof text === 'string' && text.length > 0);
  const content: AssistantMessage['content'] = texts.length ? [{ type: 'text', text: texts.join('\n') }] : [];
  if (value.tool_calls !== undefined) {
    requireCondition(Array.isArray(value.tool_calls) && value.tool_calls.length <= 8, 'NATIVE_TOOL_CALLS_INVALID');
    const ids = new Set<string>();
    for (const call of value.tool_calls) {
      requireCondition(call?.type === 'function' && typeof call.id === 'string' &&
        typeof call.function?.name === 'string' && typeof call.function.arguments === 'string',
        'NATIVE_TOOL_CALL_INVALID');
      requireCondition(TOOL_CALL_ID_PATTERN.test(call.id) && !ids.has(call.id),
        'NATIVE_TOOL_CALL_ID_INVALID');
      ids.add(call.id);
      requireCondition(TOOL_NAME_PATTERN.test(call.function.name), 'NATIVE_TOOL_NAME_INVALID');
      const args = parseWireJson(call.function.arguments, 'NATIVE_TOOL_ARGUMENTS_INVALID');
      requireCondition(args && typeof args === 'object' && !Array.isArray(args), 'NATIVE_TOOL_ARGUMENTS_INVALID');
      // Argument strings and keys cross the same UTF-8 boundary as the
      // reply text above; a lone surrogate anywhere in them has no
      // encoding and must not be recorded as the call the model made.
      const pending: unknown[] = [args];
      while (pending.length) {
        const node = pending.pop();
        if (typeof node === 'string') {
          requireCondition(node.isWellFormed(), 'NATIVE_TOOL_ARGUMENTS_INVALID');
        } else if (node !== null && typeof node === 'object') {
          for (const [key, entry] of Object.entries(node)) {
            requireCondition(key.isWellFormed(), 'NATIVE_TOOL_ARGUMENTS_INVALID');
            pending.push(entry);
          }
        }
      }
      content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: args });
    }
  }
  requireCondition(['stop', 'length', 'tool_calls'].includes(choice.finish_reason), 'NATIVE_FINISH_REASON_INVALID');
  requireCondition((choice.finish_reason === 'tool_calls') === content.some(part => part.type === 'toolCall'),
    'NATIVE_FINISH_REASON_MISMATCH');
  // A refusal is the model declining the turn, so it cannot also request a
  // tool: the provider would emit the call for dispatch beside the refusal
  // text, executing work the model just refused to do.
  requireCondition(!(typeof value.refusal === 'string' && value.refusal.length > 0 &&
    content.some(part => part.type === 'toolCall')), 'NATIVE_FINISH_REASON_MISMATCH');
  requireCondition(raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage) &&
    ['prompt_tokens', 'completion_tokens'].every(key =>
      Number.isSafeInteger(raw.usage[key]) && raw.usage[key] >= 0) &&
    Number.isSafeInteger(raw.usage.prompt_tokens + raw.usage.completion_tokens) &&
    // Every funded call prompts with a non-system turn (prepareModelRequest
    // refuses a system-only context), so a usage claiming the prompt cost
    // zero tokens is false accounting evidence, the mirror of the
    // zero-completion-token refusal below.
    raw.usage.prompt_tokens > 0 &&
    // The recorded usage is accounting evidence: a total the provider states
    // must be the sum it claims to total, not a second, disagreeing figure
    // silently dropped in favour of the computed one.
    (raw.usage.total_tokens === undefined ||
      raw.usage.total_tokens === raw.usage.prompt_tokens + raw.usage.completion_tokens) &&
    (content.length === 0 || raw.usage.completion_tokens > 0) &&
    Number.isSafeInteger(modelContextWindow) && (modelContextWindow as number) > 0 &&
    raw.usage.prompt_tokens <= (modelContextWindow as number) &&
    // The completion is bounded by the same window: a reply cannot have
    // generated more tokens than the model can hold, so a completion
    // count beyond the window is false accounting evidence, the mirror
    // of the prompt bound above.
    raw.usage.completion_tokens <= (modelContextWindow as number),
  'NATIVE_USAGE_REQUIRED');
  return {
    role: 'assistant', content, api: WIRE_PROTOCOL, provider: PROVIDER_ID, model: modelId,
    responseId: raw.id, stopReason: choice.finish_reason === 'tool_calls' ? 'toolUse' : choice.finish_reason,
    usage: { input: raw.usage.prompt_tokens, output: raw.usage.completion_tokens,
      cacheRead: 0, cacheWrite: 0, totalTokens: raw.usage.prompt_tokens + raw.usage.completion_tokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 0,
  };
}
