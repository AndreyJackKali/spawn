import { bindingIdentity } from '../../src/contracts.ts';
import { MonidAdmissionError } from '../../src/monid-admission.ts';
import { answerConnectedRoomTool, CONNECTED_ROOM_TOOLS_VERSION, type ConnectedInstallation } from '../../src/connected-room-tools.ts';
import { CONFORMANCE_MANY, type ConformanceHost, type ConformanceReply, type ConformanceRole, type ConformanceSend } from '../../src/monid-conformance.ts';
import { answerNativeExternalTool } from '../../src/native-external-tools.ts';
import { RoomToolError } from '../../src/monid-room-tools.ts';
import { fixtureBinding } from '../native-fixture.ts';
import { D, RUN, SECRET, tenantOf, type World } from './monid-room-world.ts';
import { INPUT, PLACE, toolHost, type ToolHost } from './monid-tool-host.ts';

const RUN_ID = '01JGX222222222222222222222';
const reply = (status: string) => () => ({ status: status === 'COMPLETED' ? 200 : 202, headers: {}, text: JSON.stringify({ runId: RUN_ID, status, stoppable: status === 'RUNNING', provider: 'exa', endpoint: '/search',
  ...(status === 'COMPLETED' ? { output: { results: [{ title: 'Archive' }] }, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } } : {}) }) });
const IDENTITY: Record<ConformanceRole, { ownerId: string; roomId: string; actorId: string; scopes: string[] }> = {
  assignee: { ownerId: 'owner-01', roomId: 'room-01', actorId: 'agent-01', scopes: ['rooms:use_tools', 'rooms:read_selected'] },
  'other-room': { ownerId: 'owner-01', roomId: 'room-02', actorId: 'agent-other-room', scopes: ['rooms:use_tools', 'rooms:read_selected'] },
  'other-owner': { ownerId: 'owner-02', roomId: 'room-01', actorId: 'agent-other-owner', scopes: ['rooms:use_tools', 'rooms:read_selected'] },
  participant: { ownerId: 'owner-01', roomId: 'room-01', actorId: 'agent-participant', scopes: ['rooms:use_tools', 'rooms:read_selected'] },
  reviewer: { ownerId: 'owner-01', roomId: 'room-01', actorId: 'agent-reviewer', scopes: ['rooms:read_selected'] },
  'contact-only': { ownerId: 'owner-02', roomId: 'room-02', actorId: 'agent-contact', scopes: ['conversations:write', 'commissions:request'] },
};

/** The conformance list over recorded replies, through both real adapters. `spoil` breaks one thing, to prove the list notices. */
export function fixtureConformanceHost(spoil: (h: ToolHost) => void = () => {}, sent: (sends: ConformanceSend[]) => ConformanceSend[] = (sends) => sends, said: (reply: ConformanceReply, raw: string) => { reply: ConformanceReply; raw: string } = (reply, raw) => ({ reply, raw })): ConformanceHost {
  return { async open(executor) {
    const h = await toolHost(undefined, executor), w: World = h.w;
    w.profile.stageRequirements[0].budgetPolicy.maxCostMinor = '40000';
    w.response = reply('RUNNING');
    // The host's own reading rule: this stage's own people, whichever way they came in.
    let access: 'result' | 'accounting' | 'denied' = 'result', asker = 'agent-01';
    const wire = () => {
      Object.assign(w.ports.authority, {
        authorizeReconciliation: async () => ['agent-01', 'agent-reviewer'].includes(asker) ? access : 'denied',
        authorizeStop: async () => asker === 'agent-01' ? w.stopping : 'denied',
      });
      spoil(h);
    };
    wire();
    return {
      async given(situation) {
        switch (situation) {
          case 'assignment-revoked': w.authority.state = 'revoked'; break;
          case 'assignment-expired': w.authority.expiresAtMs = w.now - 1; break;
          case 'workflow-changed': w.authority.workflowRevision = D('9'); w.profile.workflowRevision = D('9'); w.profile.stageRequirements[0].workflowRevision = D('9'); break;
          case 'stage-changed': w.authority.stageRevision = D('9'); w.now += 5000; break;
          case 'route-disabled': w.binding.state = 'disabled'; break;
          case 'export-withdrawn': w.profile.exportPolicy.allowedDestinations = []; break;
          case 'result-access-withdrawn': access = 'denied'; break;
          case 'accounting-only': access = 'accounting'; break;
          case 'stop-withdrawn': w.stopping = 'denied'; break;
          case 'host-restarted': h.restart(); wire(); break;
          case 'reply-lost': w.response = () => { throw new Error('reset'); }; break;
          case 'run-finishes': w.response = reply('COMPLETED'); w.now = Math.max(w.now + 5000, w.runs.nextWakeMs() ?? 0); break;
          case 'many-tools': h.stage = (stage) => ({ ...stage, options: Array.from({ length: CONFORMANCE_MANY }, (_, index) => ({ ...stage.options[0]!, optionId: `route-${index}` })) }); break;
          case 'credential-of-another-tenant': w.lease = { tenantRef: tenantOf('owner-02') }; break;
          case 'credential-for-another-purpose': w.lease = { purposes: ['discover'] }; break;
          case 'workspace-wide-credential': w.lease = { tenantRef: null }; break;
        }
      },
      async ask(role, through, action, operationRef) {
        const who = IDENTITY[role];
        asker = who.actorId;
        const run = { action: 'run', option_id: action === 'run-withheld' ? 'route-withheld' : RUN.routeId, input: action === 'run-another' ? { body: { query: 'another' } } : INPUT, rationale: 'The brief needs current sources.' };
        const about = { action, operation_ref: action === 'read-unknown' ? 'original-unknown' : operationRef ?? 'original-none' };
        const request = action.startsWith('run') ? run : { ...about, action: action === 'read-unknown' ? 'read' : action };
        let raw: unknown, answer: Record<string, any>;
        if (through === 'connected-agent') {
          const installation: ConnectedInstallation = { owner_id: who.ownerId, bot_id: who.actorId, installation_id: 'install-01', scopes: who.scopes, room_ids: [who.roomId], expires_at_ms: w.now + 60_000 };
          const ask = (command: Record<string, unknown>) => answerConnectedRoomTool({ tools: h.tools, now: () => w.now, workflowRevision: async () => w.authority.workflowRevision }, installation,
            { contract_version: action === 'list-other-version' ? 'spawn.room-tools-mcp.v0' : CONNECTED_ROOM_TOOLS_VERSION, room_id: PLACE.roomId, stage_id: PLACE.stageId, ...command });
          const listing = action.startsWith('list');
          raw = await ask(listing ? { action: 'list' } : { ...request, ...(run === request ? { workflow_revision: PLACE.workflowRevision } : {}) });
          // A real client follows the pages.
          for (let page = raw as any; listing && page.data?.next_after; ) {
            page = await ask({ action: 'list', after: page.data.next_after });
            (raw as any).data.options.push(...(page.data?.options ?? []));
          }
          answer = 'error' in (raw as object) ? { kind: 'refused', code: (raw as { error: { code: string } }).error.code } : (raw as { data: Record<string, unknown> }).data;
        } else {
          // A native agent is only ever bound to its own room, so asking about another is a binding for that room.
          const binding = await fixtureBinding('conformance', { tenant_id: who.ownerId, room_id: who.roomId, actor_id: who.actorId, external_tools: { version: 'spawn.native-external-tools.v1', stage_id: PLACE.stageId, workflow_revision: PLACE.workflowRevision } });
          try {
            answer = raw = await answerNativeExternalTool(h.tools, binding, { entry: 'native', ownerId: who.ownerId, actorId: who.actorId, installationId: 'install-01' }, { binding_ref: binding.binding_ref, binding_hash: (await bindingIdentity(binding)).binding_hash,
              call_id: 'call-1', external_tools: binding.external_tools!, request: action === 'list' ? { action: 'options' } : request } as never) as never;
          } catch (error) {
            if (!(error instanceof RoomToolError || error instanceof MonidAdmissionError)) throw error;
            answer = { kind: 'refused', code: error.code };
            raw = answer;
          }
        }
        const reply: ConformanceReply = answer['kind'] === 'operation' ? { kind: 'operation', status: answer['status'], operationRef: answer['operation_ref'], showsResult: answer['result'] !== null }
          : answer['kind'] === 'refused' || answer['kind'] === 'not-started' ? { kind: 'refused', code: answer['code'] } : { kind: 'options', tools: answer['options'].map((item: { option_id: string }) => item.option_id) };
        return said(reply, JSON.stringify(raw));
      },
      async sends() { return sent(w.sent.map((item) => ({ paidRun: item.path === '/v1/run', idempotencyKey: item.headers['idempotency-key'] ?? null, tenant: item.headers['x-monid-tenant'] ?? null }))); },
      async expected() { return { tenant: tenantOf(), neverShown: [SECRET, tenantOf(), w.authority.provider.credentialRef, 'workspace-01', 'account-01'] }; },
    };
  } };
}
