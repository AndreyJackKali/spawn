import * as v from 'valibot';

// On an unknown surface the host must stop discovery and deny the operation.
const inferenceSurfaces = ['inference', 'fallback_inference', 'nested_inference', 'media_generation'] as const;
const surfaces = [...inferenceSurfaces, 'request_capture', 'response_capture', 'flue_transcript',
  'compaction_store', 'artifact', 'tool', 'file', 'cache', 'log', 'browser_state',
  'search', 'fetch', 'diagnostic_export'] as const;
const surface = v.picklist(surfaces);
const inferenceKinds = new Set<string>(inferenceSurfaces);
const mode = v.picklist(['spawn_production', 'external_host']);
const digest = v.pipe(v.string(), v.regex(/^sha256:[a-f0-9]{64}$/));
const identifier = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/));
// Reserved placeholders and the automatic router cannot identify a concrete recipient.
// Trailing separators do not make a placeholder concrete: "unknown." and
// "openrouter/auto-" name the same unresolved recipient as the bare word.
// Neither does qualifying one with a path segment: "unknown/model",
// "unknown./model" and "vendor/auto" still name an unresolved recipient,
// not the concrete destination, endpoint, model or reader being qualified.
// The dot and underscore separators the identifier grammar allows qualify
// the same way: "unknown.model", "model_unknown" and "auto.router" are
// still placeholders wearing a qualifier, not concrete recipients.
// A leading hyphen on a qualified segment is punctuation the same way:
// "vendor/-unknown" names the same unresolved recipient as
// "vendor/unknown", just as trailing "unknown-/model" does.
// (Hyphen compounds such as "auto-scaling-endpoint" stay concrete.)
const concrete = v.pipe(identifier, v.check(value => {
  const trimmed = value.replace(/[._:/-]+$/, '');
  // 'none'/'null'/'pending' and friends name the absence of a recipient the
  // same way 'unknown' does; they were accepted as concrete destinations,
  // endpoints, models and readers on every input at once.
  const placeholder = /^(unknown|any|all|default|auto|unresolved|none|null|undefined|pending|placeholder|tbd|missing|unset|unspecified)$/i;
  return !placeholder.test(trimmed) && !/^openrouter\/auto$/i.test(trimmed) &&
    !trimmed.split(/[/:._]+/).some(segment =>
      placeholder.test(segment.replace(/^[._:/-]+|[._:/-]+$/g, '')));
}));
const integer = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const group = v.picklist(['anthropic', 'openai', 'google', 'xai', 'other']);
const safetySetting = v.picklist(['allow', 'zdr_only']);
const dataClass = v.picklist(['public', 'private_work', 'private_receipt', 'private_identity', 'private_media']);
function setOf<T extends v.GenericSchema<string, string>>(item: T, minimum = 0) {
  return v.pipe(v.array(item), v.minLength(minimum), v.maxLength(64),
    v.check(values => new Set(values).size === values.length), v.transform(values => values.sort()));
}
const scope = { binding_hash: digest, policy_revision: digest, mode };
const edge = v.strictObject({
  id: identifier, surface, call_site: identifier, destination: concrete, endpoint: concrete,
  endpoint_policy_revision: digest, channel: v.picklist(['openrouter', 'external_inference', 'sink']),
  model: v.nullable(concrete), openrouter_group: v.nullable(group),
  implicit_fallbacks: v.literal('disabled'), require_parameters: v.boolean(),
  credential_ref: v.nullable(v.pipe(v.string(), v.regex(/^credential-ref:[0-9a-f]{32}$/))),
  classes: setOf(dataClass, 1), readers: setOf(concrete, 1),
  max_routine_retention_seconds: integer, required_parameters: setOf(identifier),
});
const planSchema = v.strictObject({
  version: v.literal('spawn.disclosure-plan.v1'), ...scope, disabled: setOf(surface),
  edges: v.pipe(v.array(edge), v.minLength(1), v.maxLength(256)),
});
const openRouter = v.strictObject({
  account_revision: digest, guardrail_revision: digest, group, effective_zdr: v.boolean(),
  account_safety_retention: safetySetting,
  guardrail_safety_retention: v.picklist(['allow', 'zdr_only', 'not_applicable']),
  endpoint_tier: v.picklist(['zdr', 'safety', 'retaining']),
});
// The gate only matches inside [observed_at_ms, expires_at_ms), so a
// window expiring at or before its observation contains no instant: an
// eligible qualification carrying one can never match, at any now. That
// is malformed input, not stale evidence -- refuse it at parse time
// instead of denying stale_evidence forever. A merely old window
// (observed < expires <= now) still parses and stays stale_evidence.
const qualification = v.pipe(v.strictObject({
  scope: v.strictObject(scope), subject: edge, evidence_hash: digest, eligible: v.boolean(), observed_at_ms: integer,
  expires_at_ms: integer, retention_seconds: integer, supported_parameters: setOf(identifier),
  openrouter: v.nullable(openRouter),
}), v.check(q => q.expires_at_ms > q.observed_at_ms));
const snapshotSchema = v.strictObject({
  plan: planSchema, qualifications: v.pipe(v.array(qualification), v.minLength(1), v.maxLength(256)),
});
const contextSchema = v.strictObject({ ...scope, now_ms: integer, max_age_ms: integer });

export type DisclosurePlan = v.InferOutput<typeof planSchema>;
export type DisclosureSnapshot = v.InferOutput<typeof snapshotSchema>;
export type DisclosureContext = v.InferOutput<typeof contextSchema>;
export type DisclosureDecision = { status: 'match' } | { status: 'deny', reason:
  'invalid_input' | 'scope_mismatch' | 'inventory_mismatch' | 'destination_mismatch' |
  'stale_evidence' | 'unqualified_destination' };

type Edge = v.InferOutput<typeof edge>;
type Qualification = v.InferOutput<typeof qualification>;

// Both objects have been rebuilt in schema order. Set-valued fields are normalized at parse time.
function sameEdge(a: Edge, b: Edge): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function routeQualified(e: Edge, q: Qualification, hostMode: DisclosureContext['mode']): boolean {
  if (!q.eligible || q.retention_seconds > e.max_routine_retention_seconds ||
      !e.required_parameters.every(p => q.supported_parameters.includes(p))) return false;
  if (!inferenceKinds.has(e.surface)) {
    // A sink (log, cache, file, ...) has no model or OpenRouter group, and
    // must not carry a credential reference either: qualifying one would
    // match a plan that discloses a credential to a storage/log surface.
    return e.channel === 'sink' && e.model === null && e.openrouter_group === null &&
      e.credential_ref === null &&
      q.openrouter === null && !e.require_parameters && e.required_parameters.length === 0;
  }
  if (e.model === null || !e.require_parameters) return false;
  if (e.channel === 'external_inference') {
    return hostMode === 'external_host' && e.openrouter_group === null && q.openrouter === null;
  }
  const policy = q.openrouter;
  if (e.channel !== 'openrouter' || !policy || policy.group !== e.openrouter_group) return false;
  const excludesSafety = policy.account_safety_retention === 'zdr_only' ||
    policy.guardrail_safety_retention === 'zdr_only';
  if (policy.endpoint_tier === 'zdr') {
    return q.retention_seconds === 0 && policy.effective_zdr && excludesSafety;
  }
  if (q.retention_seconds === 0) return false;
  if (policy.endpoint_tier === 'safety') return !excludesSafety;
  return !policy.effective_zdr && !excludesSafety;
}

// A shared (DAG-shaped) input is copied once per reference, so depth alone
// does not bound the snapshot: a depth-24 binary DAG expands to millions of
// nodes. Cap the total nodes materialized across all three inputs. The
// largest schema-valid snapshot (256 edges + 256 qualifications, 64-entry
// sets) stays well under this budget.
const MAX_SNAPSHOT_NODES = 200_000;

function snapshotPlainJson(value: unknown, depth: number, budget: { remaining: number }): unknown {
  if (depth > 32) throw new Error('DEPTH');
  if (--budget.remaining < 0) throw new Error('NODES');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('NUMBER');
    return value;
  }
  if (typeof value !== 'object') throw new Error('TYPE');
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
      throw new Error('ARRAY');
    }
    const items: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, i);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('ARRAY_ENTRY');
      items[i] = snapshotPlainJson(descriptor.value, depth + 1, budget);
    }
    return items;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error('OBJECT_PROTO');
  const keys = Reflect.ownKeys(value);
  const copy: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== 'string') throw new Error('SYMBOL_KEY');
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error('OBJECT_ENTRY');
    Object.defineProperty(copy, key, {
      value: snapshotPlainJson(descriptor.value, depth + 1, budget),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

/**
 * Compare a host-discovered operation to the separately retrieved, authoritative policy snapshot.
 * Inputs are decoded JSON; the return value carries no authority and performs no dispatch.
 */
export function checkDisclosurePlan(context: unknown, snapshot: unknown, observed: unknown): DisclosureDecision {
  // valibot reads inherited fields and Proxy get traps, so materialize a plain JSON snapshot from own data descriptors first.
  let safeContext: unknown;
  let safeSnapshot: unknown;
  let safeObserved: unknown;
  try {
    const budget = { remaining: MAX_SNAPSHOT_NODES };
    safeContext = snapshotPlainJson(context, 0, budget);
    safeSnapshot = snapshotPlainJson(snapshot, 0, budget);
    safeObserved = snapshotPlainJson(observed, 0, budget);
  } catch {
    return { status: 'deny', reason: 'invalid_input' };
  }
  const c = v.safeParse(contextSchema, safeContext);
  const s = v.safeParse(snapshotSchema, safeSnapshot);
  const o = v.safeParse(planSchema, safeObserved);
  if (!c.success || !s.success || !o.success) return { status: 'deny', reason: 'invalid_input' };
  const { plan, qualifications } = s.output;
  for (const candidate of [plan, o.output]) {
    if (candidate.binding_hash !== c.output.binding_hash || candidate.policy_revision !== c.output.policy_revision ||
        candidate.mode !== c.output.mode) return { status: 'deny', reason: 'scope_mismatch' };
  }
  const plannedSurfaces = new Set(plan.edges.map(e => e.surface));
  if (plannedSurfaces.size + plan.disabled.length !== surfaces.length ||
      plan.disabled.some(k => plannedSurfaces.has(k)) || JSON.stringify(plan.disabled) !== JSON.stringify(o.output.disabled))
    return { status: 'deny', reason: 'inventory_mismatch' };

  const actual = new Map(o.output.edges.map(e => [e.id, e]));
  const facts = new Map(qualifications.map(q => [q.subject.id, q]));
  if (new Set(plan.edges.map(e => e.id)).size !== plan.edges.length ||
      actual.size !== o.output.edges.length || facts.size !== qualifications.length ||
      actual.size !== plan.edges.length || facts.size !== plan.edges.length)
    return { status: 'deny', reason: 'inventory_mismatch' };
  for (const e of plan.edges) {
    const a = actual.get(e.id);
    const q = facts.get(e.id);
    if (!a || !q || !sameEdge(e, a) || !sameEdge(e, q.subject))
      return { status: 'deny', reason: 'destination_mismatch' };
    if (q.scope.binding_hash !== plan.binding_hash || q.scope.policy_revision !== plan.policy_revision ||
        q.scope.mode !== plan.mode) return { status: 'deny', reason: 'scope_mismatch' };
    if (c.output.now_ms < q.observed_at_ms || c.output.now_ms >= q.expires_at_ms ||
        c.output.now_ms - q.observed_at_ms > c.output.max_age_ms)
      return { status: 'deny', reason: 'stale_evidence' };
    if (!routeQualified(e, q, c.output.mode)) return { status: 'deny', reason: 'unqualified_destination' };
  }
  return { status: 'match' };
}
