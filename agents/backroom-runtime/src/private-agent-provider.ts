import * as v from 'valibot';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  createAssistantMessageEventStream,
  createProvider,
  type AssistantMessage,
  type Provider,
  type ProviderStreams,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import {
  canonicalJson,
  interruptible,
  requireCondition,
  sha256,
  signalAborted,
} from './contracts.ts';
import { nativeExecutionContext } from './execution-context.ts';
import {
  NATIVE_RESEARCH_EMPTY_ROSTER,
  NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH,
} from './native-research-contract.ts';
import {
  PRIVATE_AGENT_MODEL,
  PRIVATE_AGENT_PROTOCOL,
  PRIVATE_AGENT_PROVIDER,
  PRIVATE_AGENT_SYSTEM,
  PRIVATE_AGENT_MESSAGE,
  PRIVATE_AGENT_STATUS,
  type PrivateAgentAuthority,
} from './private-agent-contract.ts';
import {
  parsePrivateAgentBinding,
  privateAgentReceiptSchema,
} from './private-agent-schemas.ts';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const DATE_LABEL_PATTERN = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([1-9][0-9]?), ([0-9]{4})$/;

// The date suffix is the one part of the sealed prompt allowed to
// change, so it must still be a date: a shape-only check accepted
// `Xyz, Abc 99, 2026`, `Sat, Feb 30, 2026` and a weekday that does
// not match the day, qualifying a prompt Flue never rendered. The
// research wire validates the same suffix as a real calendar date.
function isValidCalendarDateLabel(value: string): boolean {
  const match = DATE_LABEL_PATTERN.exec(value);
  if (!match) return false;
  const [, weekday, month, dayText, yearText] = match;
  const monthIndex = MONTHS.indexOf(month as typeof MONTHS[number]);
  const day = Number(dayText);
  const year = Number(yearText);
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === monthIndex &&
    date.getUTCDate() === day &&
    WEEKDAYS[date.getUTCDay()] === weekday;
}

// trim() removes neither default-ignorable format characters (U+200B,
// U+2060, joiners on their own) nor blank fillers (U+2800) nor lone
// combining marks (Mn/Me, e.g. U+0301) or private-use/noncharacter
// code points (Co/Noncharacter, no assigned glyph), so a conversation
// ID made only of them passed the blank check while naming nothing visible. Strip
// them from a validation copy only, so marks on a visible base and
// joiners inside visible text keep working, and the ID itself is
// passed through unchanged. Same guard the native and research
// providers apply to their instance IDs.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\p{Co}\p{Noncharacter_Code_Point}\u2800\u115f\u1160\u3164\uffa0\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string): boolean =>
  value.replace(BLANK_RENDERING, '').trim().length > 0;

// As in the native and research providers: an abort settles the turn even
// while the authority has not answered resolveConversation yet, instead of
// leaving the stream unsettled until the authority eventually replies.
function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signalAborted(signal)) {
    void pending.catch(() => {});
    return Promise.reject(new Error('PRIVATE_ROOM_RUNTIME_ABORTED'));
  }
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (complete: () => void) => {
      if (settled) return;
      settled = true;
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Listener cleanup must not prevent settlement.
      }
      complete();
    };
    const onAbort = () =>
      finish(() => reject(new Error('PRIVATE_ROOM_RUNTIME_ABORTED')));
    try {
      signal.addEventListener('abort', onAbort, { once: true });
    } catch {
      finish(() => reject(new Error('PRIVATE_ROOM_RUNTIME_ABORTED')));
    }
    pending.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

export function privateAgentProvider(
  authority: () => PrivateAgentAuthority,
): Provider {
  const stream: ProviderStreams['stream'] = (model, context, options) => {
    const output = createAssistantMessageEventStream(),
      execution = nativeExecutionContext();
    void (async () => {
      requireCondition(
        execution.callSite === 'root' &&
          model.id === PRIVATE_AGENT_MODEL &&
          model.api === PRIVATE_AGENT_PROTOCOL &&
          model.provider === PRIVATE_AGENT_PROVIDER,
        'PRIVATE_ROOM_RUNTIME_MODEL_CHANGED',
      );
      const selectedOptions: SimpleStreamOptions | undefined = options;
      requireCondition(
        !selectedOptions?.apiKey &&
          !selectedOptions?.fetch &&
          !selectedOptions?.env &&
          !selectedOptions?.headers &&
          !selectedOptions?.onPayload &&
          !selectedOptions?.onResponse &&
          !selectedOptions?.samplingParams &&
          !selectedOptions?.reasoning &&
          !selectedOptions?.deferred &&
          selectedOptions?.temperature === undefined &&
          selectedOptions?.toolChoice === undefined &&
          (selectedOptions?.maxTokens === undefined ||
            selectedOptions.maxTokens === 128),
        'PRIVATE_ROOM_RUNTIME_OVERRIDE_DENIED',
      );
      const tools = getCurrentTools(context.messages);
      requireCondition(
        tools.length === 1 &&
          (await sha256(canonicalJson(tools[0]))) ===
            NATIVE_RESEARCH_FRAMEWORK_TOOL_HASH,
        'PRIVATE_ROOM_RUNTIME_TOOLS_DENIED',
      );
      const system = getCurrentSystemPrompt(context.messages);
      const prefix =
        PRIVATE_AGENT_SYSTEM +
        '\n\n' +
        NATIVE_RESEARCH_EMPTY_ROSTER +
        '\n\nDate: ';
      requireCondition(
        typeof system === 'string' &&
          system.startsWith(prefix) &&
          isValidCalendarDateLabel(system.slice(prefix.length)),
        'PRIVATE_ROOM_RUNTIME_PROMPT_CHANGED',
      );
      const messages = context.messages.filter(
        (message) => message.role !== 'system',
      );
      requireCondition(
        messages.length > 0 &&
          messages.at(-1)?.role === 'user' &&
          messages.every((message) =>
            message.role === 'user'
              ? typeof message.content === 'string'
                ? message.content === PRIVATE_AGENT_MESSAGE
                : message.content.length === 1 &&
                  message.content[0]?.type === 'text' &&
                  message.content[0].text === PRIVATE_AGENT_MESSAGE
              : message.role === 'assistant' &&
                message.content.length === 1 &&
                message.content[0]?.type === 'text' &&
                message.content[0].text === PRIVATE_AGENT_STATUS,
          ),
        'PRIVATE_ROOM_RUNTIME_PROMPT_CHANGED',
      );
      const native = authority();
      // The event context and the runtime instance name the same Flue
      // instance from two sources, as in the native and research
      // providers: when they disagree the context is confused, and
      // preferring the event id would resolve and execute another
      // room's retained work inside this instance's turn. Fail closed
      // on a malformed context or a mismatch instead of executing
      // whichever conversation the event id happens to name.
      const flue = execution.flue;
      requireCondition(
        flue !== null && typeof flue === 'object' && !Array.isArray(flue),
        'PRIVATE_ROOM_RUNTIME_CONTEXT_REQUIRED',
      );
      const eventContext = flue.eventContext;
      requireCondition(
        eventContext === undefined ||
          (eventContext !== null &&
            typeof eventContext === 'object' &&
            !Array.isArray(eventContext)),
        'PRIVATE_ROOM_RUNTIME_CONTEXT_REQUIRED',
      );
      const eventId = eventContext?.id;
      const runtimeInstanceId = flue.instanceId;
      requireCondition(
        (eventId === undefined ||
          (typeof eventId === 'string' && hasVisibleText(eventId))) &&
          (runtimeInstanceId === undefined ||
            (typeof runtimeInstanceId === 'string' &&
              hasVisibleText(runtimeInstanceId))),
        'PRIVATE_ROOM_RUNTIME_CONTEXT_REQUIRED',
      );
      requireCondition(
        eventId === undefined ||
          runtimeInstanceId === undefined ||
          eventId === runtimeInstanceId,
        'PRIVATE_ROOM_RUNTIME_CONTEXT_CHANGED',
      );
      const instance = eventId ?? runtimeInstanceId;
      requireCondition(instance, 'PRIVATE_ROOM_RUNTIME_CONTEXT_REQUIRED');
      const signal = options?.signal;
      requireCondition(
        !signalAborted(signal),
        'PRIVATE_ROOM_RUNTIME_ABORTED',
      );
      const binding = await parsePrivateAgentBinding(
        await abortable(
          Promise.resolve(native.resolveConversation(instance)),
          signal,
        ),
      );
      requireCondition(
        binding.conversation_id === instance && !signalAborted(signal),
        'PRIVATE_ROOM_RUNTIME_CONTEXT_CHANGED',
      );
      // The binding deadline bounds execution, as in the native and
      // research providers: an expired binding must not run the
      // retained private work, and work that outlives the deadline
      // must not report success.
      requireCondition(
        Date.now() < binding.deadline_ms && !signalAborted(signal),
        'PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED',
      );
      // Bound the wait itself, as the native and research providers do:
      // checking the deadline/abort only before and after execute leaves
      // a hung authority holding the turn open past both.
      // The checks above only refuse work that starts late or reports
      // late: without interruptible, an execute that never answers left
      // the turn unsettled past both the abort and the binding deadline,
      // unlike the native and research providers this comment mirrors.
      const result = v.parse(
        privateAgentReceiptSchema,
        await interruptible(
          native.execute({
            selector: binding.selector,
            binding_ref: binding.binding_ref,
            binding_hash: binding.binding_hash,
          }),
          binding.deadline_ms,
          signal,
          {
            aborted: 'PRIVATE_ROOM_RUNTIME_ABORTED',
            deadlineExceeded: 'PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED',
          },
        ),
      );
      requireCondition(
        result.binding_hash === binding.binding_hash &&
          !signalAborted(signal),
        'PRIVATE_ROOM_RUNTIME_RECEIPT_CHANGED',
      );
      // The receipt state is the outcome of the retained work: a pending,
      // needs-attention or cancelled receipt must not complete this turn
      // as a successful stop, or the submission reads as finished work
      // that never succeeded. Only a succeeded receipt emits the status.
      requireCondition(
        result.state === 'succeeded',
        'PRIVATE_ROOM_RUNTIME_NOT_SUCCEEDED',
      );
      requireCondition(
        Date.now() < binding.deadline_ms,
        'PRIVATE_ROOM_RUNTIME_DEADLINE_EXCEEDED',
      );
      const message: AssistantMessage = {
        role: 'assistant',
        content: [{ type: 'text', text: PRIVATE_AGENT_STATUS }],
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        model: PRIVATE_AGENT_MODEL,
        responseId: result.result_ref,
        stopReason: 'stop',
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      output.push({ type: 'start', partial: message });
      output.push({ type: 'text_start', contentIndex: 0, partial: message });
      output.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: PRIVATE_AGENT_STATUS,
        partial: message,
      });
      output.push({
        type: 'text_end',
        contentIndex: 0,
        content: PRIVATE_AGENT_STATUS,
        partial: message,
      });
      output.push({ type: 'done', reason: 'stop', message });
    })().catch(() => {
      const message: AssistantMessage = {
        role: 'assistant',
        content: [],
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        model: PRIVATE_AGENT_MODEL,
        stopReason: 'error',
        errorMessage: 'PRIVATE_ROOM_RUNTIME_UNAVAILABLE',
        timestamp: 0,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      output.push({ type: 'error', reason: 'error', error: message });
    });
    return output;
  };
  return createProvider({
    id: PRIVATE_AGENT_PROVIDER,
    auth: {
      apiKey: {
        name: 'Native private authority binding',
        resolve: async () => ({ auth: {} }),
      },
    },
    models: [
      {
        id: PRIVATE_AGENT_MODEL,
        name: PRIVATE_AGENT_MODEL,
        api: PRIVATE_AGENT_PROTOCOL,
        provider: PRIVATE_AGENT_PROVIDER,
        baseUrl: 'https://native.invalid',
        reasoning: false,
        input: ['text'],
        contextWindow: 4096,
        maxTokens: 128,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    api: { stream, streamSimple: stream },
  });
}
