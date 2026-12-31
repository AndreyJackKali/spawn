import type { RoomToolResult } from './monid-room-tools.ts';
import type { MonidQueueEntry } from './monid-start-queue.ts';
import type { StageDisposition } from './monid-stage-coverage.ts';

/**
 * What a person or agent is shown about one stage's tool work (Monid program M15,
 * Spawn issue #1136). Pure: it imports types only, so a screen can use it as it is.
 *
 * It only describes. Every action names the exact stage revision and operation it is
 * for, and the host judges each one again when it arrives. Three things are never
 * merged into one word: whether the tool finished, whether the room accepted the
 * result, and what was charged.
 */
export const ROOM_TOOL_VIEW_VERSION = 'spawn.room-tool-view.v1' as const;

export type RoomToolViewState =
  | 'available' | 'unavailable' | 'needs-person' | 'needs-permission' | 'needs-answer' | 'access-denied'
  | 'proposed' | 'admitted' | 'running' | 'stopping'
  | 'awaiting-review' | 'accepted' | 'changes-needed' | 'rejected'
  | 'failed' | 'cancelled' | 'superseded' | 'outcome-unknown' | 'blocked';
export type RoomToolActionId = 'run' | 'withdraw' | 'stop' | 'check-again' | 'review' | 'ask-owner' | 'answer-questions' | 'open-recovery' | 'choose-another';

type Options = Extract<RoomToolResult, { kind: 'options' }>;
type Operation = Extract<RoomToolResult, { kind: 'operation' }>;

export interface RoomToolViewFacts {
  place: { roomId: string; stageId: string; workflowRevision: string; stageRevision: string };
  /** The stage in the room's own words. */
  stage: { title: string; acceptance: string; disposition: StageDisposition | null };
  /** What this viewer may do now, from the host. */
  viewer: { sees: 'nothing' | 'accounting' | 'result'; mayRun: boolean; mayStop: boolean; mayReview: boolean; mayGrant: boolean };
  /** From `MonidRoomTools`. Null when this viewer cannot ask. */
  options: Options | null;
  /** The option someone put forward but nobody has started. */
  proposal: { optionId: string; by: string } | null;
  queue: MonidQueueEntry | null;
  operation: Operation | null;
  /** The revision the operation was made for. */
  madeFor: { workflowRevision: string; stageRevision: string } | null;
  /** The option used or put forward, in words a person would use. */
  tool: { optionId: string; name: string; does: string; effect: 'read' | 'artifact' | 'external' | 'financial' | 'persistent'; shares: string[]; sendsTo: string[]; canStop: boolean } | null;
  payer: string | null;
  /** The standing permission this runs under. */
  grant: { name: string; untilMs: number | null } | null;
  /** What the provider reported before it was settled. */
  reportedMinor: string | null;
  attribution: { agent: string; entry: 'native' | 'connected-agent' } | null;
  recovery: { role: string; deadlineMs: number } | null;
}

export interface RoomToolAction {
  id: RoomToolActionId; label: string; enabled: boolean;
  /** Said to the viewer when it is off. */
  why: string | null;
  /** What the host must check it against. A stale one must be refused. */
  about: { roomId: string; stageId: string; workflowRevision: string; stageRevision: string; optionId: string | null; operationRef: string | null; entryRef: string | null; subjectDigest: string | null };
}
export interface RoomToolView {
  version: typeof ROOM_TOOL_VIEW_VERSION;
  state: RoomToolViewState; title: string; message: string;
  /** Fixture data, never a provider's. Must be shown. */
  synthetic: boolean;
  /** Read out at once, or when the reader is idle. */
  announce: 'assertive' | 'polite';
  /** The three separate facts, in this order. */
  progress: Array<{ about: 'tool' | 'review' | 'payment'; label: string; value: string; tone: 'quiet' | 'busy' | 'good' | 'warn' }>;
  /** What will happen, before anyone starts it. */
  plan: Array<{ label: string; value: string }>;
  money: Array<{ about: 'most' | 'held' | 'reported' | 'final'; label: string; value: string }>;
  permission: string | null;
  actions: RoomToolAction[];
  result: { valid: boolean; empty: boolean; text: string; cut: boolean; gaps: string[]; files: Array<{ name: string; note: string }> } | null;
  by: string | null;
  /** Identifiers for whoever checks the record. Closed until opened. */
  details: Array<{ label: string; value: string }>;
}

/** Micro-USD to dollars, exactly. Small amounts keep every digit that matters. */
export function dollars(minor: string): string {
  if (!/^-?[0-9]{1,19}$/.test(minor)) return 'unknown';
  const value = BigInt(minor), size = value < 0n ? -value : value;
  const cents = (size % 1_000_000n).toString().padStart(6, '0').replace(/0{1,4}$/, '');
  return `${value < 0n ? '-' : ''}$${size / 1_000_000n}.${cents}`;
}

const EXCLUDED: Record<string, string> = {
  CAPABILITY_MISSING: 'It cannot do what this stage needs.', OUTPUT_MISMATCH: 'Its result does not fit this stage.', EFFECT_NOT_PERMITTED: 'It would do more than this stage allows.',
  DESTINATION_NOT_ALLOWED: 'It would send work somewhere this room does not allow.', AUTHORITY_DENIED: 'This room was refused permission to use it.', COST_UNBOUNDED: 'Nobody can say the most it could cost.',
  TOO_SLOW: 'It would finish too late.', COMMISSION_TERMS_MISSING: 'The other room has not set its terms.', HOST_BLOCKED: 'It is switched off here.', AUTHORITY_NOT_GRANTED: 'This room does not have permission to use it yet.',
  BUDGET_EXCEEDED: 'It could cost more than this stage may spend.', COMMISSION_NOT_FUNDED: 'The other room’s work is not funded yet.', NOT_READY: 'It is not ready right now.', EVIDENCE_STALE: 'Its last check is too old.',
};
const REFUSED: Record<string, string> = {
  MONID_STARTS_PAUSED: 'New starts are switched off for now.', MONID_BUDGET_INSUFFICIENT: 'There is not enough money left in this stage’s budget.', MONID_BUDGET_EXCEEDED: 'It could cost more than this stage may spend.',
  MONID_RATE_LIMITED: 'The provider is too busy.', MONID_AUTHORITY_REVOKED: 'The permission was withdrawn.', MONID_AUTHORITY_EXPIRED: 'The permission has run out.', NO_CAPACITY_IN_TIME: 'It could not start before its deadline.', WITHDRAWN: 'It was withdrawn before it started.',
};
const EFFECT = { read: 'Looks things up. Changes nothing.', artifact: 'Makes a file.', external: 'Acts outside SPAWN.', financial: 'Moves money.', persistent: 'Creates something that stays.' } as const;
const SETTLING: Record<string, string> = { 'not-read': 'Bill not read yet', 'refund-overlap': 'Being checked against a refund' };

export function roomToolView(facts: RoomToolViewFacts): RoomToolView {
  const { place, stage, viewer, options, operation, queue, tool } = facts;
  const base = { version: ROOM_TOOL_VIEW_VERSION, synthetic: (operation ?? options)?.mode === 'synthetic', by: facts.attribution === null ? null : `${facts.attribution.agent}, ${facts.attribution.entry === 'native' ? 'a room agent' : 'a connected agent'}` };
  const about: RoomToolAction['about'] = { ...pick(place), optionId: tool?.optionId ?? null, operationRef: operation?.operation_ref ?? null, entryRef: queue?.entryRef ?? null, subjectDigest: viewer.sees === 'result' ? (operation?.result?.subject_digest ?? null) : null };
  const act = (id: RoomToolActionId, label: string, why: string | null = null): RoomToolAction => ({ id, label, enabled: why === null, why, about });
  if (viewer.sees === 'nothing') {
    // Not even that work exists.
    return { ...base, synthetic: false, by: null, state: 'access-denied', title: 'You cannot see this stage', message: 'Ask the room’s owner for access.', announce: 'polite', progress: [], plan: [], money: [], permission: null, actions: [], result: null, details: [] };
  }
  const chosen = options?.options.find((item) => item.option_id === tool?.optionId) ?? null;
  const plan = tool === null ? [] : [
    { label: 'What it does', value: tool.does }, { label: 'Effect', value: EFFECT[tool.effect] },
    { label: 'What it shares', value: tool.shares.length === 0 ? 'Nothing from this room' : tool.shares.join(', ') }, { label: 'Who receives it', value: tool.sendsTo.length === 0 ? 'Nobody outside SPAWN' : tool.sendsTo.join(', ') },
    { label: 'Who pays', value: facts.payer ?? 'Nobody has been set' },
  ];
  const most = chosen === null ? [] : [{ about: 'most' as const, label: 'Most it can cost', value: chosen.cost_bound_minor === null ? 'No firm limit, so it cannot run' : dollars(chosen.cost_bound_minor) }];
  const permission = facts.grant === null ? null : `Allowed by “${facts.grant.name}”. No new approval is needed.`;
  const start = viewer.mayRun ? null : 'You can look at this work but not start it.';
  const make = (state: RoomToolViewState, title: string, message: string, actions: RoomToolAction[], more: Partial<RoomToolView> = {}): RoomToolView => ({
    ...base, state, title, message, announce: 'polite', progress: [], plan, money: most, permission: null, actions, result: null,
    details: [{ label: 'Stage', value: place.stageId }, { label: 'Workflow revision', value: place.workflowRevision }], ...more,
  });

  if (operation !== null) return ofOperation();
  if (stage.disposition === 'human-contribution') return make('needs-person', 'A person does this stage', 'A tool cannot stand in for them.', []);
  if (queue !== null && (queue.state === 'waiting' || queue.state === 'starting')) {
    return make('admitted', queue.state === 'waiting' ? 'Waiting for its turn' : 'Starting', queue.code === 'MONID_RATE_LIMITED' ? 'The provider is busy. It will try again by itself.' : 'It starts by itself. You can leave this page.',
      [act('withdraw', 'Take it out of the line', queue.state === 'starting' ? 'It is already starting.' : start)],
      { progress: [{ about: 'tool', label: 'Tool', value: 'Not started', tone: 'busy' }, { about: 'review', label: 'Your review', value: 'Nothing to review yet', tone: 'quiet' }, { about: 'payment', label: 'Payment', value: 'Nothing charged', tone: 'quiet' }], permission });
  }
  if (queue?.state === 'stuck' || queue?.state === 'lost') return unknown('It may have started. Nobody has heard back.');
  if (queue?.state === 'refused' && queue.code === 'WITHDRAWN' && queue.tries > 0) {
    return unknown('It was withdrawn from the line. An earlier attempt may have started.');
  }
  if (queue !== null && (queue.state === 'refused' || queue.state === 'expired') && facts.proposal === null) {
    const actions = options === null ? [act('check-again', 'Try again')]
      : [act('choose-another', 'See other ways'), act('ask-owner', 'Ask the owner', viewer.mayGrant ? 'You are the owner.' : null)];
    return make('blocked', 'It did not start', `${REFUSED[queue.code ?? ''] ?? 'The room refused it.'} Nothing was charged.`, actions, { announce: 'assertive' });
  }
  if (options === null) return make('unavailable', 'Tools are not available here', 'The room could not list its tools. Try again.', [act('check-again', 'Try again')], { announce: 'assertive' });
  if (options.outcome === 'clarify') return make('needs-answer', 'This stage needs an answer first', options.questions.join(' '), [act('answer-questions', 'Answer', start)]);
  if (chosen !== null && tool !== null && chosen.usable && facts.proposal?.optionId === chosen.option_id) {
    return make('proposed', `${facts.proposal.by} suggests ${tool.name}`, 'Nothing has started and nothing is charged.', [act('run', `Run ${tool.name}`, start), act('choose-another', 'See other ways')], { permission });
  }
  if (chosen !== null && tool !== null && chosen.usable) return make('available', `${tool.name} can do this`, 'Nothing has started and nothing is charged.', [act('run', `Run ${tool.name}`, start)], { permission });
  const reasons = [...new Set((chosen?.reasons ?? options.options.flatMap((item) => item.reasons)).map((reason) => EXCLUDED[reason] ?? 'It cannot be used here.'))];
  if (options.outcome === 'additional-authority') {
    return make('needs-permission', 'This needs permission', reasons.join(' '), [viewer.mayGrant ? act('ask-owner', 'Change what this room may do') : act('ask-owner', 'Ask the owner')]);
  }
  if (options.outcome === 'use-local') return make('unavailable', 'No outside tool is needed', 'This room can already do the work.', []);
  return make('unavailable', 'No tool can do this yet', reasons.length === 0 ? 'Nobody has approved a tool for this work.' : reasons.join(' '), options.outcome === 'defer' ? [act('check-again', 'Check again')] : [act('ask-owner', 'Tell the owner', viewer.mayGrant ? 'You are the owner.' : null)]);

  function ofOperation(): RoomToolView {
    const op = operation!;
    const current = facts.madeFor !== null && facts.madeFor.workflowRevision === place.workflowRevision && facts.madeFor.stageRevision === place.stageRevision;
    const charged = op.cost.net_minor !== null;
    const money: RoomToolView['money'] = [...most,
      ...(op.cost.held_minor === '0' ? [] : [{ about: 'held' as const, label: 'Set aside', value: dollars(op.cost.held_minor) }]),
      ...(charged || facts.reportedMinor === null ? [] : [{ about: 'reported' as const, label: 'Provider says', value: `${dollars(facts.reportedMinor)}, not final` }]),
      ...(charged ? [{ about: 'final' as const, label: 'Charged', value: dollars(op.cost.net_minor!) }] : [])];
    const ended = !['starting', 'running', 'unknown'].includes(op.status);
    const toolSays = { starting: 'Starting', running: 'Running', unknown: 'Not known', refused: 'Did not start', cancelled: op.stop === 'confirmed' ? 'Stopped' : 'Ended', superseded: 'Finished', failed: 'Failed' }[op.status as string] ?? 'Finished';
    const outdated = !current && op.status !== 'accepted' || op.status === 'superseded';
    const reviewSays = outdated ? 'Not needed' : { accepted: 'Accepted', 'revision-needed': 'Changes needed', rejected: 'Rejected', 'in-review': 'Waiting for a reviewer', finished: 'Being prepared' }[op.status as string] ?? 'Nothing to review';
    const progress: RoomToolView['progress'] = [
      { about: 'tool', label: 'Tool', value: toolSays, tone: ended ? (op.status === 'failed' ? 'warn' : 'quiet') : op.status === 'unknown' ? 'warn' : 'busy' },
      { about: 'review', label: 'Room review', value: reviewSays, tone: outdated ? 'quiet' : op.status === 'accepted' ? 'good' : op.status === 'in-review' ? 'busy' : op.status === 'rejected' || op.status === 'revision-needed' ? 'warn' : 'quiet' },
      { about: 'payment', label: 'Payment', value: op.status === 'refused' ? 'Nothing charged' : op.status === 'unknown' ? 'May have been charged' : !ended ? 'Decided when the run ends' : charged && op.cost.unsettled === null ? 'Settled' : SETTLING[op.cost.unsettled ?? ''] ?? 'Not settled yet', tone: charged && op.cost.unsettled === null || op.status === 'refused' ? 'quiet' : ended || op.status === 'unknown' ? 'warn' : 'busy' },
    ];
    const shown = op.result === null || viewer.sees !== 'result' ? null : {
      valid: op.result.valid, empty: op.result.empty, text: op.result.untrusted_text, cut: op.result.truncated, gaps: [...(op.result.problem === null ? [] : ['The result is not in the form this stage expects.']), ...op.result.limitations],
      files: op.result.artifacts.map((file) => ({ name: file.name, note: file.state === 'stored' ? `Saved, ${file.bytes ?? 0} bytes` : file.state === 'wanted' ? 'Being copied' : file.state === 'erased' ? 'Deleted' : 'Not available' })),
    };
    const details = [{ label: 'Operation', value: op.operation_ref }, { label: 'Stage', value: place.stageId }, { label: 'Made for workflow revision', value: facts.madeFor?.workflowRevision ?? 'unknown' },
      ...(op.code === null ? [] : [{ label: 'Last code', value: op.code }]), ...(op.cost.unsettled === null ? [] : [{ label: 'Payment state', value: op.cost.unsettled }]), ...(shown === null ? [] : [{ label: 'Result digest', value: op.result!.subject_digest }])];
    const show = (state: RoomToolViewState, title: string, message: string, actions: RoomToolAction[], more: Partial<RoomToolView> = {}) => make(state, title, message, actions, { progress, money, details, result: shown, ...more });
    const name = tool?.name ?? 'The tool';
    const cost = charged ? `It still cost ${dollars(op.cost.net_minor!)}.` : 'What it cost is not settled yet.';
    if (op.status === 'unknown') return { ...unknown('The request may have reached the provider. It is never started a second time, so it cannot be paid twice.'), progress, money, details: [...details, ...(facts.recovery === null ? [] : [{ label: 'Handled by', value: facts.recovery.role }, { label: 'Due', value: new Date(facts.recovery.deadlineMs).toISOString() }])] };
    // A late answer to an earlier version of the work is history, whatever it says.
    if (outdated) return show('superseded', 'This was for an earlier version', 'The stage has changed since. This result is kept but cannot be used here.', ended ? [] : [stopAction()], { result: null });
    switch (op.status) {
      case 'starting': return show('running', `Starting ${name}`, 'You can leave this page.', [act('stop', 'Stop', 'It has not started yet.')], { permission });
      case 'running': {
        const asked = op.stop === 'requested' || op.stop === 'accepted';
        return show(asked ? 'stopping' : 'running', asked ? 'Asked to stop' : `${name} is running`, asked ? 'It may still finish and be charged.'
          : op.stop === 'refused' ? 'The provider would not stop it just then. You can ask again.' : op.stop === 'unanswered' ? 'The provider did not answer the request to stop. You can ask again.' : 'You can leave this page.', [stopAction(), act('check-again', 'Check now')]);
      }
      case 'finished': return show('running', 'Preparing the result', 'It finished. The result is being checked and copied.', [act('check-again', 'Check now')]);
      case 'in-review': return show('awaiting-review', shown?.valid === false ? 'It finished, but the result looks wrong' : 'Ready for review', viewer.sees === 'result' ? `Accept it only if: ${stage.acceptance}` : 'You cannot see the result, only what it cost.',
        [act('review', 'Review the result', !viewer.mayReview ? 'You are not a reviewer of this stage.' : viewer.sees !== 'result' ? 'You cannot see the result.' : null)], { announce: shown?.valid === false ? 'assertive' : 'polite' });
      case 'accepted': return show('accepted', 'Accepted', current ? 'This stage can use the result.' : 'It was accepted for an earlier version of this stage.', []);
      case 'revision-needed': return show('changes-needed', 'The reviewer asked for changes', `${cost} A new run is a new cost.`, [act('choose-another', 'Plan the next step', start)]);
      case 'rejected': return show('rejected', 'Rejected', `${cost} This stage does not use it.`, [act('choose-another', 'See other ways', start)]);
      case 'cancelled': return show('cancelled', 'Cancelled', charged ? `It was charged ${dollars(op.cost.net_minor!)} before it stopped.` : 'What it cost is not settled yet.', [act('choose-another', 'See other ways', start)], { result: null });
      case 'refused': return show('blocked', 'It did not start', `${REFUSED[op.code ?? ''] ?? 'The provider refused it.'} Nothing was charged.`, [act('choose-another', 'See other ways', start)], { announce: 'assertive' });
      default: return show('failed', `${name} failed`, 'There is no usable result.', [act('choose-another', 'See other ways', start)], { announce: 'assertive', result: null });
    }

    function stopAction(): RoomToolAction {
      if (op.stop === 'unsupported' || tool?.canStop === false) return act('stop', 'Stop', 'This tool cannot be stopped once it starts.');
      if (!['none', 'refused', 'unanswered'].includes(op.stop)) return act('stop', 'Stop', 'Already asked.');
      return act('stop', 'Stop', viewer.mayStop ? null : 'You cannot stop this run.');
    }
  }

  function unknown(message: string): RoomToolView {
    const recovery = facts.recovery === null ? [] : [{ label: 'Handled by', value: facts.recovery.role }, { label: 'Due', value: new Date(facts.recovery.deadlineMs).toISOString() }];
    return make('outcome-unknown', 'We do not know what happened', message, [act('check-again', 'Look for it again', start), act('open-recovery', 'See who is handling it', facts.recovery === null ? 'Nobody is assigned yet.' : null)], {
      announce: 'assertive', details: [{ label: 'Stage', value: place.stageId }, ...recovery], progress: [{ about: 'tool', label: 'Tool', value: 'Not known', tone: 'warn' }, { about: 'review', label: 'Room review', value: 'Nothing to review', tone: 'quiet' }, { about: 'payment', label: 'Payment', value: 'May have been charged', tone: 'warn' }] });
  }
}
const pick = ({ roomId, stageId, workflowRevision, stageRevision }: RoomToolViewFacts['place']) => ({ roomId, stageId, workflowRevision, stageRevision });
