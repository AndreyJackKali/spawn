// One set of facts for every state a room can be in. All of it is invented.
const D = (ch) => `sha256:${ch.repeat(64)}`;
const place = { roomId: 'room-archive', stageId: 'step-02', workflowRevision: D('a'), stageRevision: D('b') };
const options = (over = {}, option = {}) => ({
  version: 'spawn.room-tools.v1', mode: 'synthetic', kind: 'options', outcome: 'selected', recommended: 'route-search', questions: [], retry_at_ms: null, output_contract: 'findings', acceptance: null,
  options: [{ option_id: 'route-search', kind: 'provider-tool', usable: true, reasons: [], cost_bound_minor: '10000', completes_in_ms: 60000, ...option }], ...over,
});
const result = (over = {}) => ({
  evidence_ref: 'original-01', subject_digest: D('c'), valid: true, problem: null, empty: false, limitations: ['Only pages in English were searched.'],
  untrusted_text: 'Harbour office log, 1924. "The east crane was moved in March." Source: city archive, box 12.', truncated: false,
  artifacts: [{ name: 'log-page-12.pdf', state: 'stored', digest: D('d'), bytes: 48213, content_type: 'application/pdf', problem: null }], ...over,
});
const operation = (status, over = {}) => ({
  version: 'spawn.room-tools.v1', mode: 'synthetic', kind: 'operation', operation_ref: 'original-01', status, existing: true, stop: 'none', code: null,
  cost: { held_minor: '0', net_minor: '10000', unsettled: null }, result: null, ...over,
});
const queue = (state, code = null) => ({ entryRef: 'start-01', ownerId: 'owner', roomId: place.roomId, stageId: place.stageId, routeId: 'route-search', state, tries: 1, enqueuedMs: 0, readyMs: 0, deadlineMs: 1, startedMs: null, originalId: null, code });
const HELD = { cost: { held_minor: '10000', net_minor: null, unsettled: 'still-running' } };
export const base = {
  place, stage: { title: 'Find when the east crane was moved', acceptance: 'Every finding names its source.', disposition: 'qualified-enabled' },
  viewer: { sees: 'result', mayRun: true, mayStop: true, mayReview: true, mayGrant: false }, options: options(), proposal: null, queue: null, operation: null,
  madeFor: { workflowRevision: place.workflowRevision, stageRevision: place.stageRevision },
  tool: { optionId: 'route-search', name: 'Archive search', does: 'Searches public archives and returns pages with their sources.', effect: 'read', shares: ['The question for this stage'], sendsTo: ['Monid', 'Exa'], canStop: true },
  payer: 'The harbour project', grant: { name: 'Research tools for this room', untilMs: null }, reportedMinor: null, attribution: null, recovery: null,
};
const ran = { attribution: { agent: 'Mara', entry: 'native' } };
/** [name shown in the demo, state it must give, facts] */
export const states = [
  ['Available', 'available', {}],
  ['Suggested by an agent', 'proposed', { proposal: { optionId: 'route-search', by: 'Mara' }, ...ran }],
  ['Waiting for its turn', 'admitted', { queue: queue('waiting') }],
  ['Running', 'running', { operation: operation('running', HELD), ...ran }],
  ['Asked to stop', 'stopping', { operation: operation('running', { ...HELD, stop: 'accepted' }), ...ran }],
  ['Running, cannot be stopped', 'running', { operation: operation('running', { ...HELD, stop: 'unsupported' }), attribution: { agent: 'Hermes', entry: 'connected-agent' } }],
  ['Ready for review, bill not final', 'awaiting-review', { operation: operation('in-review', { cost: { held_minor: '10000', net_minor: null, unsettled: 'provisional' }, result: result() }), reportedMinor: '9000', ...ran }],
  ['Finished with an error inside', 'awaiting-review', { operation: operation('in-review', { result: result({ valid: false, problem: 'RESULTS_MISSING', untrusted_text: '{"error":"upstream timeout"}', artifacts: [], limitations: [] }) }), ...ran }],
  ['Accepted', 'accepted', { operation: operation('accepted', { result: result() }), ...ran }],
  ['Changes needed', 'changes-needed', { operation: operation('revision-needed', { result: result() }), ...ran }],
  ['Rejected', 'rejected', { operation: operation('rejected', { result: result() }), ...ran }],
  ['Failed', 'failed', { operation: operation('failed', { code: 'MONID_PROVIDER_ERROR' }), ...ran }],
  ['Cancelled', 'cancelled', { operation: operation('cancelled', { stop: 'confirmed', cost: { held_minor: '0', net_minor: '4000', unsettled: null } }), ...ran }],
  ['Outcome unknown', 'outcome-unknown', { operation: operation('unknown', { cost: { held_minor: '10000', net_minor: null, unsettled: 'not-read' } }), recovery: { role: 'tool operator', deadlineMs: 1798000000000 }, ...ran }],
  ['Made for an earlier version', 'superseded', { operation: operation('in-review', { result: result() }), madeFor: { workflowRevision: D('9'), stageRevision: D('9') }, ...ran }],
  ['Could not start', 'blocked', { operation: operation('refused', { code: 'MONID_RATE_LIMITED', cost: { held_minor: '0', net_minor: '0', unsettled: null } }), ...ran }],
  ['Needs permission', 'needs-permission', { grant: null, options: options({ outcome: 'additional-authority', recommended: null }, { usable: false, reasons: ['AUTHORITY_NOT_GRANTED'] }) }],
  ['Needs an answer', 'needs-answer', { options: options({ outcome: 'clarify', recommended: null, questions: ['Which harbour?'] }) }],
  ['No tool yet', 'unavailable', { tool: null, grant: null, options: options({ outcome: 'unavailable', recommended: null, options: [] }) }],
  ['No firm price limit', 'unavailable', { options: options({ outcome: 'unavailable', recommended: null }, { usable: false, reasons: ['COST_UNBOUNDED'], cost_bound_minor: null }) }],
  ['A person’s stage', 'needs-person', { stage: { ...base.stage, title: 'Confirm the date with the harbour master', disposition: 'human-contribution' }, tool: null, grant: null }],
  ['A read-only reviewer', 'awaiting-review', { viewer: { sees: 'result', mayRun: false, mayStop: false, mayReview: true, mayGrant: false }, operation: operation('in-review', { result: result() }), ...ran }],
  ['No access', 'access-denied', { viewer: { sees: 'nothing', mayRun: false, mayStop: false, mayReview: false, mayGrant: false }, operation: operation('accepted', { result: result() }) }],
].map(([name, state, change]) => [name, state, { ...base, ...change }]);
