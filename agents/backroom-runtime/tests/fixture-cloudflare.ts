import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { BackroomRuntime } from '../src/cloudflare.ts';
import {
  SyntheticNativeAuthority, syntheticGatewayResponse, type FixtureScenario, type FixtureStore,
  type SyntheticGatewayRequest, type SyntheticGatewayResult,
} from './native-fixture.ts';
import {
  canonicalJson, requireCondition, sha256,
  type AcceptedWorkPreference, type NativeAuthority, type NativeDispatchIntent, type NativeDispatchReceipt, type NativeModelRequest,
  type NativeExternalToolRequest, type NativeToolRequest, type NativeWorkBinding,
} from '../src/contracts.ts';
import { answerNativeExternalTool } from '../src/native-external-tools.ts';
import { toolHost, type ToolHost } from './fixtures/monid-tool-host.ts';

export { BackroomRuntime };

export interface FixtureEnv {
  NATIVE_RECORDS: DurableObjectNamespace<SyntheticNativeRecords>;
  GATEWAY_RECORDS: DurableObjectNamespace<SyntheticGatewayRecords>;
  NATIVE_WORK: NativeAuthority & { noteModelCallback(id: string): Promise<void> };
  RUNTIME: Service<BackroomRuntime>;
}

function sqliteStore(ctx: DurableObjectState): FixtureStore {
  ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS fixture_records (key TEXT PRIMARY KEY, body TEXT NOT NULL)');
  return {
    get<T>(key: string): T | undefined {
      const rows = [...ctx.storage.sql.exec<{ body: string }>('SELECT body FROM fixture_records WHERE key=?', key)];
      return rows[0] ? JSON.parse(rows[0].body) as T : undefined;
    },
    set(key, value) {
      ctx.storage.sql.exec('INSERT INTO fixture_records (key,body) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET body=excluded.body',
        key, JSON.stringify(value));
    },
    list<T>(prefix: string): T[] {
      return [...ctx.storage.sql.exec<{ body: string }>('SELECT body FROM fixture_records WHERE substr(key,1,?)=? ORDER BY key',
        prefix.length, prefix)].map(row => JSON.parse(row.body) as T);
    },
  };
}

export class SyntheticGatewayRecords extends DurableObject<FixtureEnv> {
  private records: FixtureStore;
  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    super(ctx, env);
    this.records = sqliteStore(ctx);
  }

  async execute(input: SyntheticGatewayRequest): Promise<SyntheticGatewayResult> {
    const { request } = input;
    const key = `${request.binding_ref}:${request.request_key}`;
    const original = this.records.get<{ input: SyntheticGatewayRequest; response: SyntheticGatewayResult }>(key);
    if (original) {
      requireCondition(canonicalJson(original.input) === canonicalJson(input), 'FIXTURE_GATEWAY_INPUT_CONFLICT');
      return original.response;
    }
    requireCondition(await sha256(request.wire_text) === request.wire_sha256, 'FIXTURE_GATEWAY_WIRE_MISMATCH');
    const wire = JSON.parse(request.wire_text);
    requireCondition(wire.provider.allow_fallbacks === false && wire.stream === false,
      'FIXTURE_GATEWAY_CONTRACT_MISMATCH');
    const response = await syntheticGatewayResponse(input);
    this.records.set(key, { input, response });
    return response;
  }

  snapshot(ref: string) {
    return this.records.list<{ input: SyntheticGatewayRequest; response: SyntheticGatewayResult }>(`${ref}:`);
  }
}

export class SyntheticNativeRecords extends DurableObject<FixtureEnv> {
  private authority: SyntheticNativeAuthority;
  protected records: FixtureStore;
  constructor(ctx: DurableObjectState, env: FixtureEnv) {
    super(ctx, env);
    this.records = sqliteStore(ctx);
    this.authority = new SyntheticNativeAuthority(this.records,
      input => this.env.GATEWAY_RECORDS.getByName('gateway').execute(input));
  }

  /** The whole Monid stack on this Durable Object's own SQLite, over recorded replies. */
  private external?: Promise<ToolHost>;
  private async toolHost(): Promise<ToolHost> {
    const { storage } = this.ctx;
    this.external ??= toolHost({
      exec: (query, ...bindings) => storage.sql.exec(query, ...bindings) as Iterable<Record<string, unknown>>,
      transaction: (run) => storage.transactionSync(run),
    });
    const host = await this.external;
    host.w.now = Date.now();
    host.w.response = () => {
      const status = this.records.get<string>('external-provider') ?? 'COMPLETED';
      return { status: 200, headers: {}, text: JSON.stringify({ runId: '01JGX222222222222222222222', status, stoppable: status === 'RUNNING', provider: 'exa', endpoint: '/search',
        ...(status === 'COMPLETED' ? { output: { results: ['EXTERNAL_RESULT_FROM_FIXTURE'] }, cost: { currency: 'USD', value: 0.01 }, providerResponse: { httpStatus: 200 } } : {}) }) };
    };
    return host;
  }
  externalProvider(status: string) { this.records.set('external-provider', status); }
  async executeExternalTool(call: NativeExternalToolRequest) {
    const binding = await this.authority.resolveWork(call.binding_ref, 'dispatch');
    const host = await this.toolHost();
    const result = await answerNativeExternalTool(host.tools, binding, host.w.principal, call);
    this.records.set(`external:${call.binding_ref}:${call.call_id}`, { request: call.request, result, starts: host.w.originals.size });
    return result;
  }
  async externalTick() {
    const host = await this.toolHost();
    // Everything is due: the fixture does not wait for the real backoff.
    host.w.now += 600_000;
    return { ...await host.tools.tick(), originals: host.w.originals.size, balance: host.w.ledger.balance('room-01') };
  }

  configurePreference(binding: NativeWorkBinding, text: string) {
    requireCondition(binding.work_preference, 'FIXTURE_PREFERENCE_REQUIRED');
    this.authority.configure(binding, 'text');
    this.records.set('preference:' + binding.binding_ref, { pin: binding.work_preference, text });
  }
  revokePreference(ref: string) { this.records.set('preference:' + ref, null); }
  private preference(ref: string, pin: AcceptedWorkPreference) {
    const row = this.records.get<{ pin: AcceptedWorkPreference; text: string }>('preference:' + ref);
    requireCondition(row && canonicalJson(row.pin) === canonicalJson(pin), 'NATIVE_PREFERENCE_REVOKED');
    return row.text;
  }
  async preparePreferenceDispatch(intent: NativeDispatchIntent, pin: AcceptedWorkPreference) {
    this.preference(intent.binding_ref, pin);
    await this.authority.prepareDispatch(intent);
    return this.preference(intent.binding_ref, pin);
  }
  executePreferenceModel(req: NativeModelRequest, pin: AcceptedWorkPreference) {
    this.preference(req.binding_ref, pin);
    return this.authority.executeModel(req);
  }
  executePreferenceTool(req: NativeToolRequest, pin: AcceptedWorkPreference) {
    this.preference(req.binding_ref, pin);
    return this.authority.executeTool(req);
  }
  readPreferenceAdmission(intent: NativeDispatchIntent, pin: AcceptedWorkPreference) {
    this.preference(intent.binding_ref, pin);
    return this.authority.readAdmission(intent.binding_ref);
  }
  configure(binding: NativeWorkBinding, scenario: FixtureScenario) { this.authority.configure(binding, scenario); }
  resolveWork(ref: string, action: 'dispatch' | 'read' | 'abort') { return this.authority.resolveWork(ref, action); }
  prepareDispatch(intent: NativeDispatchIntent) { return this.authority.prepareDispatch(intent); }
  recordAdmission(intent: NativeDispatchIntent, receipt: NativeDispatchReceipt) { return this.authority.recordAdmission(intent, receipt); }
  readAdmission(ref: string) { return this.authority.readAdmission(ref); }
  resolveConversation(id: string) { return this.authority.resolveConversation(id); }
  executeModel(request: NativeModelRequest) { return this.authority.executeModel(request); }
  executeTool(request: NativeToolRequest) { return this.authority.executeTool(request); }
  stop(ref: string) { return this.authority.stop(ref); }
  noteModelCallback(id: string) { this.authority.callback(id); }
  snapshot(ref: string) { return { ...this.authority.snapshot(ref), external: this.records.list<Record<string, unknown>>(`external:${ref}:`) }; }
}

export class SyntheticNativeService extends WorkerEntrypoint<FixtureEnv> implements NativeAuthority {
  private records() { return this.env.NATIVE_RECORDS.getByName('authority'); }
  preparePreferenceDispatch(intent: NativeDispatchIntent, pin: AcceptedWorkPreference) {
    return this.records().preparePreferenceDispatch(intent, pin);
  }
  executePreferenceModel(req: NativeModelRequest, pin: AcceptedWorkPreference) {
    return this.records().executePreferenceModel(req, pin);
  }
  executePreferenceTool(req: NativeToolRequest, pin: AcceptedWorkPreference) {
    return this.records().executePreferenceTool(req, pin);
  }
  readPreferenceAdmission(intent: NativeDispatchIntent, pin: AcceptedWorkPreference) {
    return this.records().readPreferenceAdmission(intent, pin);
  }
  resolveWork(ref: string, action: 'dispatch' | 'read' | 'abort') { return this.records().resolveWork(ref, action); }
  prepareDispatch(intent: NativeDispatchIntent) { return this.records().prepareDispatch(intent); }
  recordAdmission(intent: NativeDispatchIntent, receipt: NativeDispatchReceipt) { return this.records().recordAdmission(intent, receipt); }
  readAdmission(ref: string) { return this.records().readAdmission(ref); }
  resolveConversation(id: string) { return this.records().resolveConversation(id); }
  executeModel(request: NativeModelRequest) { return this.records().executeModel(request); }
  executeTool(request: NativeToolRequest) { return this.records().executeTool(request); }
  async executeExternalTool(call: NativeExternalToolRequest): Promise<unknown> { return this.records().executeExternalTool(call); }
  stop(ref: string) { return this.records().stop(ref); }
  noteModelCallback(id: string) { return this.records().noteModelCallback(id); }
}
