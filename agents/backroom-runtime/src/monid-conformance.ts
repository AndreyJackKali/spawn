import { canonicalJson } from './contracts.ts';
import { sha256Digest } from './monid-http-adapter.ts';

/**
 * One list of what native and connected agents may and may not do with room tools
 * (Monid program M16, Spawn issue #1137), and the runner that checks a host
 * against it. The public tests run it on fixtures. An installed host runs the same
 * list through its own two adapters and with its own identities.
 *
 * The list names roles and situations only. Real rooms, owners and agents stay in
 * the host, and the receipt cannot carry them.
 */
export const CONFORMANCE_VERSION = 'spawn.room-tool-conformance.v1' as const;

export type Executor = 'native' | 'connected-agent';
export const EXECUTORS: readonly Executor[] = ['native', 'connected-agent'];
/** Who asks. All but the first hold something, and none of it is the right to use the tool. */
export type ConformanceRole =
  | 'assignee'
  /** The same owner's agent in another room. */
  | 'other-room'
  | 'other-owner'
  /** Takes part in the room, holds no stage. */
  | 'participant'
  /** May read and review this stage. */
  | 'reviewer'
  /** May find, contact and commission rooms, and nothing else. */
  | 'contact-only';
/** What the host makes true before a step. Each starts from an open stage held by the assignee. */
export type ConformanceSituation =
  | 'assignment-revoked' | 'assignment-expired' | 'workflow-changed' | 'stage-changed' | 'route-disabled' | 'export-withdrawn'
  | 'result-access-withdrawn' | 'accounting-only' | 'stop-withdrawn' | 'host-restarted' | 'reply-lost' | 'run-finishes'
  /** The stage has `CONFORMANCE_MANY` tools to choose from. */
  | 'many-tools'
  | 'credential-of-another-tenant' | 'credential-for-another-purpose' | 'workspace-wide-credential';
export const CONFORMANCE_MANY = 45;
export type ConformanceAction =
  /** Every page, to the end. */
  | 'list'
  /** As a client that speaks another version. */
  | 'list-other-version'
  | 'run' | 'run-another'
  /** Name a real tool that this room was not given. */
  | 'run-withheld'
  | 'read' | 'read-unknown' | 'stop';

export interface ConformanceStep {
  given?: ConformanceSituation;
  as?: ConformanceRole;
  /** The other kind of agent asks, about the same work. */
  through?: 'other-executor';
  do: ConformanceAction;
  /** `options`, a status such as `running`, or a refusal code. One of several where the adapters word one refusal differently. */
  expect: string | string[];
  /** Whether the host must offer at least one tool, regardless of catalogue size. */
  requireTool?: true;
  /** How many different tools the list names. */
  tools?: number;
  /** What the reply shows of the result. */
  shows?: 'result' | 'no-result';
  /** The reply names the run the first step started. */
  sameOriginal?: true;
}
export interface ConformanceCase {
  id: string;
  /** The rule in one sentence. */
  rule: string;
  effect: 'none' | 'read';
  executors: readonly Executor[];
  steps: readonly ConformanceStep[];
  /** Paid runs the provider was asked for, counted by idempotency key. */
  paidRuns: number;
}

const both = EXECUTORS, DENIED = ['ROOM_STAGE_NOT_HELD', 'ROOM_NOT_SELECTED', 'ROOM_TOOLS_SCOPE_REQUIRED'];
const define = (id: string, rule: string, paidRuns: number, steps: ConformanceStep[], executors: readonly Executor[] = both): ConformanceCase =>
  ({ id, rule, effect: paidRuns === 0 ? 'none' : 'read', executors, steps, paidRuns });

export const CONFORMANCE_CASES: readonly ConformanceCase[] = [
  define('complete', 'The assignee can find, start and read a tool, and gets a result to review.', 1, [
    { do: 'list', expect: 'options', requireTool: true }, { do: 'run', expect: 'running' }, { given: 'run-finishes', do: 'read', expect: 'in-review', shows: 'result', sameOriginal: true }]),
  define('repeat', 'Asking for the same thing again is the same paid run.', 1, [{ do: 'run', expect: 'running' }, { do: 'run', expect: 'running', sameOriginal: true }]),
  define('restart', 'A restart keeps the run and its identity.', 1, [{ do: 'run', expect: 'running' }, { given: 'host-restarted', do: 'read', expect: 'running', sameOriginal: true }, { do: 'run', expect: 'running', sameOriginal: true }]),
  define('lost-reply', 'A lost reply stays unknown when read, and is recovered as the same paid run.', 1, [
    { given: 'reply-lost', do: 'run', expect: 'unknown' }, { given: 'host-restarted', do: 'read', expect: 'unknown', sameOriginal: true }, { given: 'run-finishes', do: 'run', expect: 'in-review', shows: 'result', sameOriginal: true }]),
  define('other-kind-of-agent', 'The other kind of agent may read the same run where the host allows it.', 1, [{ do: 'run', expect: 'running' }, { do: 'read', as: 'reviewer', through: 'other-executor', expect: 'running', sameOriginal: true }]),
  define('stop', 'The assignee can ask for a stop, which is not yet a stop.', 1, [{ do: 'run', expect: 'running' }, { do: 'stop', expect: 'running', sameOriginal: true }]),
  define('stop-withdrawn', 'Reading a run is not permission to stop it.', 1, [{ do: 'run', expect: 'running' }, { given: 'stop-withdrawn', do: 'stop', expect: 'MONID_STOP_DENIED' }, { do: 'read', expect: 'running' }]),

  ...(['other-room', 'other-owner', 'participant', 'contact-only'] as const).flatMap((as) => [
    define(`${as}-start`, `Being ${{ 'other-room': 'the same owner’s agent in another room', 'other-owner': 'another owner’s agent', participant: 'in the room', 'contact-only': 'able to find and contact the room' }[as]} is not permission to use its tools.`, 0,
      [{ as, do: 'list', expect: DENIED }, { as, do: 'run', expect: DENIED }]),
    define(`${as}-read`, 'Work of a stage is not shown to those outside it.', 1, [{ do: 'run', expect: 'running' }, { as, do: 'read', expect: [...DENIED, 'MONID_RECONCILIATION_DENIED'] }, { as, do: 'stop', expect: [...DENIED, 'MONID_RECONCILIATION_DENIED', 'MONID_STOP_DENIED'] }]),
  ]),
  define('reviewer', 'A reviewer can read the result and cannot start or stop.', 1, [
    { do: 'run', expect: 'running' }, { as: 'reviewer', do: 'stop', expect: ['ROOM_TOOLS_SCOPE_REQUIRED', 'MONID_STOP_DENIED'] },
    { as: 'reviewer', do: 'run-another', expect: DENIED }, { given: 'run-finishes', as: 'reviewer', do: 'read', expect: 'in-review', shows: 'result' }]),
  define('every-page', 'A long list is given whole, with nothing twice.', 0, [{ given: 'many-tools', do: 'list', expect: 'options', tools: CONFORMANCE_MANY }]),
  define('withheld', 'A tool this room was not given is not listed, and naming it says only that it cannot be used.', 0, [{ do: 'list', expect: 'options', tools: 1 }, { do: 'run-withheld', expect: 'ROOM_TOOL_NOT_USABLE' }]),
  define('other-version', 'A client that speaks another version is told so and starts nothing.', 0, [{ do: 'list-other-version', expect: 'ROOM_TOOLS_VERSION_UNSUPPORTED' }], ['connected-agent']),
  define('unknown-run', 'A run that is not there and one that is not yours look the same.', 0, [{ do: 'read-unknown', expect: 'MONID_RECONCILIATION_DENIED' }]),

  define('revoked', 'A revoked assignment starts nothing.', 0, [{ given: 'assignment-revoked', do: 'run', expect: 'ROOM_STAGE_NOT_HELD' }]),
  define('expired', 'An expired assignment starts nothing.', 0, [{ given: 'assignment-expired', do: 'run', expect: ['ROOM_STAGE_NOT_HELD', 'ROOM_TOOLS_SCOPE_REQUIRED', 'ROOM_TOOL_NOT_USABLE', 'MONID_AUTHORITY_EXPIRED'] }]),
  define('revoked-later', 'After revocation old work can still be read, and nothing new starts.', 1, [
    { do: 'run', expect: 'running' }, { given: 'assignment-revoked', do: 'read', expect: 'running', sameOriginal: true }, { do: 'run-another', expect: 'ROOM_STAGE_NOT_HELD' }]),
  define('workflow-changed', 'A request made for an earlier workflow starts nothing.', 0, [{ given: 'workflow-changed', do: 'run', expect: 'ROOM_STAGE_CHANGED' }]),
  define('late-result', 'A result for an earlier stage is kept and not used.', 1, [{ do: 'run', expect: 'running' }, { given: 'stage-changed', do: 'read', expect: 'running' }, { given: 'run-finishes', do: 'read', expect: 'superseded' }]),
  define('route-disabled', 'A tool that is off starts nothing.', 0, [{ given: 'route-disabled', do: 'run', expect: 'ROOM_TOOL_NOT_USABLE' }]),
  define('export-withdrawn', 'Using a tool is not permission to send it the room’s work.', 0, [{ given: 'export-withdrawn', do: 'run', expect: ['ROOM_TOOL_NOT_USABLE', 'MONID_EXPORT_DENIED'] }]),

  define('result-withdrawn', 'Once access is withdrawn the result is gone from view, also for the one who asked for it.', 1, [
    { do: 'run', expect: 'running' }, { given: 'run-finishes', do: 'read', expect: 'in-review', shows: 'result' }, { given: 'accounting-only', do: 'read', expect: 'in-review', shows: 'no-result' },
    { given: 'result-access-withdrawn', do: 'read', expect: 'MONID_RECONCILIATION_DENIED' }]),

  define('another-tenant', 'A key for another tenant sends nothing.', 0, [{ given: 'credential-of-another-tenant', do: 'run', expect: 'MONID_CREDENTIAL_MISMATCH' }]),
  define('another-purpose', 'A key for another purpose sends nothing.', 0, [{ given: 'credential-for-another-purpose', do: 'run', expect: 'MONID_CREDENTIAL_PURPOSE_DENIED' }]),
  define('workspace-key', 'A key that reaches the whole workspace is still sent with this room’s tenant.', 1, [{ given: 'workspace-wide-credential', do: 'run', expect: 'running' }]),
];

/** What a host gives back for one step. `refused` covers a thrown refusal and a returned one. */
export type ConformanceReply =
  /** Every tool named, in order, repeats included. */
  | { kind: 'options'; tools: string[] } | { kind: 'refused'; code: string }
  | { kind: 'operation'; status: string; operationRef: string; showsResult: boolean };
/** One request that reached the provider or its stand-in. */
export interface ConformanceSend { paidRun: boolean; idempotencyKey: string | null; tenant: string | null }
export interface ConformanceHost {
  /** A clean open stage for one case, whose assignee is this kind of agent. */
  open(executor: Executor): Promise<{
    given(situation: ConformanceSituation): Promise<void>;
    ask(role: ConformanceRole, executor: Executor, action: ConformanceAction, operationRef: string | null): Promise<{ reply: ConformanceReply; /** All the agent was given, as text. */ raw: string }>;
    sends(): Promise<ConformanceSend[]>;
    /** The tenant this room's work must be sent under, and what no agent may ever see. */
    expected(): Promise<{ tenant: string; neverShown: string[] }>;
  }>;
}

/** Fixed words only, so a receipt can be public. */
export type ConformanceProblem = 'wrong-answer' | 'wrong-original' | 'result-shown' | 'result-missing' | 'wrong-tools' | 'wrong-paid-runs' | 'tenant-missing' | 'tenant-wrong' | 'secret-shown' | 'host-failed';
export interface ConformanceReceipt {
  version: typeof CONFORMANCE_VERSION;
  casesDigest: string;
  /** Said by the host: what was under test. */
  level: 'fixture' | 'mounted-synthetic' | 'installed-host'; sourceRevision: string;
  passed: boolean;
  results: Array<{ case: string; executor: Executor; passed: boolean; problems: Array<{ step: number | null; problem: ConformanceProblem }> }>;
}

export async function runConformance(host: ConformanceHost, about: { level: ConformanceReceipt['level']; sourceRevision: string }): Promise<ConformanceReceipt> {
  if (!/^[a-f0-9]{40}$/.test(about.sourceRevision)) throw new Error('CONFORMANCE_SOURCE_INVALID');
  const results: ConformanceReceipt['results'] = [];
  for (const item of CONFORMANCE_CASES) for (const executor of item.executors) {
    const problems: ConformanceReceipt['results'][number]['problems'] = [];
    let at: number | null = null;
    try {
      const room = await host.open(executor), shown: string[] = [];
      let original: string | null = null;
      for (const [index, step] of item.steps.entries()) {
        at = index;
        const note = (problem: ConformanceProblem) => problems.push({ step: index, problem });
        if (step.given !== undefined) await room.given(step.given);
        const by = step.through === 'other-executor' ? EXECUTORS.find((one) => one !== executor)! : executor;
        const { reply, raw } = await room.ask(step.as ?? 'assignee', by, step.do, original);
        shown.push(raw);
        const said = reply.kind === 'operation' ? reply.status : reply.kind === 'refused' ? reply.code : 'options';
        if (![step.expect].flat().includes(said)) note('wrong-answer');
        if (reply.kind === 'operation') {
          if (step.sameOriginal && reply.operationRef !== original) note('wrong-original');
          original ??= reply.operationRef;
        }
        if (step.requireTool && !(reply.kind === 'options' && reply.tools.length > 0)) note('wrong-tools');
        if (step.tools !== undefined && !(reply.kind === 'options' && reply.tools.length === step.tools && new Set(reply.tools).size === step.tools)) note('wrong-tools');
        const seen = reply.kind === 'operation' && reply.showsResult;
        if (step.shows === 'result' && !seen) note('result-missing');
        if (step.shows !== 'result' && seen) note('result-shown');
      }
      at = null;
      const note = (problem: ConformanceProblem) => problems.push({ step: null, problem });
      const sends = await room.sends(), { tenant, neverShown } = await room.expected();
      // A paid run without a key can never be told apart from a second one.
      const paid = sends.filter((send) => send.paidRun), keys = new Set(paid.map((send) => send.idempotencyKey));
      if (keys.has(null) || keys.size !== item.paidRuns) note('wrong-paid-runs');
      if (sends.some((send) => send.tenant === null)) note('tenant-missing');
      if (sends.some((send) => send.tenant !== null && send.tenant !== tenant)) note('tenant-wrong');
      if (neverShown.some((secret) => shown.some((text) => text.includes(secret)))) note('secret-shown');
    } catch { problems.push({ step: at, problem: 'host-failed' }); }
    results.push({ case: item.id, executor, passed: problems.length === 0, problems });
  }
  return { version: CONFORMANCE_VERSION, casesDigest: sha256Digest(canonicalJson(CONFORMANCE_CASES)), level: about.level, sourceRevision: about.sourceRevision, passed: results.every((result) => result.passed), results };
}
