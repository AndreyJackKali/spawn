/** Native-only transition helper. The port must authenticate facts, not accept client assertions. */
export type RecipientScope = Readonly<{ ownerId: string; projectId: string; childId: string }>;
export type SourcePin = Readonly<{ releaseDigest: string; revisionDigest: string }>;
type Review = Readonly<{
  candidate: string;
  predecessor: string | null;
  epoch: number;
  sources: readonly SourcePin[];
  reviewReceipt: string;
  verdict: "supports" | "opposes" | "uncertain";
}>;
type Accepted = Readonly<Review & { revision: string; acceptanceReceipt: string; authorityReceipt: string }>;
export type RecipientState = Readonly<{
  initialCandidate: string;
  initialSources: readonly SourcePin[];
  epoch: number;
  known: readonly SourcePin[];
  blocked: readonly SourcePin[];
  pending: Review | null;
  accepted: Accepted | null;
  /** Candidates built from a genesis that a pre-acceptance correction amended. Absent until then. */
  retiredCandidates?: readonly string[];
  /** Genesis pins removed without an admissible replacement before acceptance.
   * Keep only this lineage eligible to revive an empty genesis. */
  vacatedGenesisSources?: readonly SourcePin[];
  /** Pre-acceptance candidates a newer review overwrote as pending. They stay
   * reviewable until a correction fences the genesis they were built from,
   * which then retires them alongside the pending candidate. Absent until then. */
  supersededCandidates?: readonly string[];
}>;
export type RecipientCommand =
  | { kind: "review"; id: string; review: Review }
  | { kind: "accept"; id: string; candidate: string; predecessor: string | null; epoch: number; reviewReceipt: string; revision: string; acceptanceReceipt: string; authorityReceipt: string }
  | { kind: "correction"; id: string; target: SourcePin; noticeReceipt: string; authorityReceipt: string; correction: "retracted" | "superseded"; replacement: SourcePin | null };
export type RecipientReply =
  | { state: "reviewed"; candidate: string }
  | { state: "accepted"; revision: string }
  | { state: "correction_recorded"; quarantined: boolean }
  | { state: "refused"; reason: "invalid" | "stale" | "unrelated" | "quarantined" | "not_authorized" | "changed_request" };
export type RecipientTransition = { next: RecipientState; reply: RecipientReply };

/** Only an authenticated canonical host may implement this port. In one durable
 * transaction: check recipient scope and current authority, verify all command
 * facts (including local predecessor, review subject, separate acceptance and
 * correction signatures/lineage), replay an exact retained original or apply
 * transition and append immutable command/receipt. Never return a stored reply
 * to a revoked caller. Corrections and retrieval quarantine must be atomic.
 * The host maps donor notices to local pins without disclosing descendant IDs.
 * Verify new source pins and dependencies against actual current release rights;
 * replacement metadata is not a grant. No client-supplied trust assertions.
 */
export interface KnowledgeRecipientPort {
  transact(scope: RecipientScope, command: RecipientCommand, key: string, fingerprint: string,
    transition: (current: RecipientState) => RecipientTransition): Promise<RecipientReply>;
}
const hex = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const opaque = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(x);
function snapshotDataFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== keys.length) {
      return null;
    }
    const out = Object.create(null) as Record<K, unknown>;
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable || !("value" in desc)) return null;
      out[key] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}
const pinKey = (x: SourcePin) => `${x.releaseDigest}:${x.revisionDigest}`;
function snapshotPin(x: unknown): SourcePin | null {
  const fields = snapshotDataFields(x, ["releaseDigest", "revisionDigest"]);
  if (!fields || !hex(fields.releaseDigest) || !hex(fields.revisionDigest)) return null;
  return { releaseDigest: fields.releaseDigest, revisionDigest: fields.revisionDigest };
}
const validPin = (x: SourcePin) => snapshotPin(x) !== null;
function snapshotScope(x: unknown): RecipientScope | null {
  const fields = snapshotDataFields(x, ["ownerId", "projectId", "childId"]);
  if (!fields || !opaque(fields.ownerId) || !opaque(fields.projectId) || !opaque(fields.childId)) return null;
  return { ownerId: fields.ownerId, projectId: fields.projectId, childId: fields.childId };
}
function snapshotSources(pins: unknown): SourcePin[] | null {
  if (!Array.isArray(pins) || pins.length > 128) return null;
  const out: SourcePin[] = [];
  for (let i = 0; i < pins.length; i++) {
    if (!Object.hasOwn(pins, i)) return null;
    const desc = Object.getOwnPropertyDescriptor(pins, i);
    if (!desc?.enumerable || !("value" in desc)) return null;
    const pin = snapshotPin(desc.value);
    if (!pin) return null;
    if (i > 0 && !(pinKey(out[i - 1]!) < pinKey(pin))) return null;
    out.push(pin);
  }
  return out;
}
const intersects = (a: readonly SourcePin[], b: readonly SourcePin[]) => {
  const keys = new Set(b.map(pinKey));
  return a.some(pin => keys.has(pinKey(pin)));
};
function union(a: readonly SourcePin[], b: readonly SourcePin[]): SourcePin[] {
  return [...new Map([...a, ...b].map(pin => [pinKey(pin), pin])).values()].sort((x,y) => pinKey(x) < pinKey(y) ? -1 : pinKey(x) > pinKey(y) ? 1 : 0);
}
function validSources(pins: readonly SourcePin[]): boolean {
  if (!Array.isArray(pins) || pins.length > 128) return false;
  for (let i = 0; i < pins.length; i++) {
    if (!Object.hasOwn(pins, i)) return false;
    const pin = pins[i]!;
    if (!validPin(pin)) return false;
    if (i > 0 && !(pinKey(pins[i - 1]!) < pinKey(pin))) return false;
  }
  return true;
}
function samePins(a: readonly SourcePin[], b: readonly SourcePin[]): boolean {
  return a.length === b.length && a.every((pin, i) => pinKey(pin) === pinKey(b[i]!));
}
const validEpoch = (x: number) => Number.isSafeInteger(x) && x >= 0;
function safeClone<T>(value: T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: structuredClone(value) };
  } catch {
    return { ok: false };
  }
}
export function initialRecipientState(candidate: string, sources: readonly SourcePin[]): RecipientState {
  const clonedSources = safeClone(sources);
  const normalized = clonedSources.ok ? snapshotSources(clonedSources.value) : null;
  if (!hex(candidate) || !normalized || normalized.length === 0) throw Error("INVALID_RECIPIENT_GENESIS");
  return { initialCandidate: candidate, initialSources: normalized, epoch: 0, known: normalized.map(pin => ({ ...pin })), blocked: [], pending: null, accepted: null };
}
/** This is only the local correction gate. The canonical host must additionally
 * authorize each retrieval against current grants and rights in the same fence. */
export function recipientLocalReuse(state: RecipientState): string | null {
  if (!state || typeof state !== "object" || Array.isArray(state)) return null;
  const accepted = state.accepted;
  if (!accepted || typeof accepted !== "object" || Array.isArray(accepted)) return null;
  const verdict = accepted.verdict;
  const revision = accepted.revision;
  if (verdict !== "supports" || !hex(revision)) return null;
  const clonedSources = safeClone(accepted.sources);
  if (!clonedSources.ok || !validSources(clonedSources.value) || clonedSources.value.length === 0) return null;
  const clonedBlocked = safeClone(state.blocked);
  if (!clonedBlocked.ok || !Array.isArray(clonedBlocked.value)) return null;
  const blocked = clonedBlocked.value;
  for (let i = 0; i < blocked.length; i++) {
    if (!Object.hasOwn(blocked, i) || !validPin(blocked[i]!)) return null;
  }
  return !intersects(clonedSources.value, blocked) ? revision : null;
}
const retired = (state: RecipientState): readonly string[] =>
  Array.isArray(state.retiredCandidates) ? state.retiredCandidates : [];
const superseded = (state: RecipientState): readonly string[] =>
  Array.isArray(state.supersededCandidates) ? state.supersededCandidates : [];
function refusal(state: RecipientState, reason: Extract<RecipientReply,{state:"refused"}>["reason"]): RecipientTransition {
  return { next: state, reply: { state: "refused", reason } };
}
function reviewTuple(r: Review): unknown[] {
  return [r.candidate,r.predecessor,r.epoch,r.sources.map(pinKey),r.reviewReceipt,r.verdict];
}
function commandIdentity(command: RecipientCommand): [string,string] {
  if (command.kind === "review") return [`review:${command.id}`, JSON.stringify(reviewTuple(command.review))];
  if (command.kind === "accept") return [`accept:${command.id}`, JSON.stringify([command.candidate,command.predecessor,command.epoch,command.reviewReceipt,command.revision,command.acceptanceReceipt,command.authorityReceipt])];
  return [`correction:${command.id}`, JSON.stringify([pinKey(command.target),command.noticeReceipt,command.authorityReceipt,command.correction,command.replacement && pinKey(command.replacement)])];
}
function snapshotCommand(c: unknown): RecipientCommand | null {
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const kindDesc = Object.getOwnPropertyDescriptor(c, "kind");
  if (!kindDesc?.enumerable || !("value" in kindDesc)) return null;
  if (kindDesc.value === "review") {
    const fields = snapshotDataFields(c, ["kind", "id", "review"]);
    if (!fields || !opaque(fields.id)) return null;
    const r = snapshotDataFields(fields.review, ["candidate", "predecessor", "epoch", "sources", "reviewReceipt", "verdict"]);
    if (!r || !hex(r.candidate) || (r.predecessor !== null && !hex(r.predecessor)) ||
        typeof r.epoch !== "number" || !validEpoch(r.epoch) || !hex(r.reviewReceipt) ||
        (r.verdict !== "supports" && r.verdict !== "opposes" && r.verdict !== "uncertain")) return null;
    const sources = snapshotSources(r.sources);
    if (!sources || sources.length === 0) return null;
    return {
      kind: "review",
      id: fields.id,
      review: {
        candidate: r.candidate,
        predecessor: r.predecessor,
        epoch: r.epoch,
        sources,
        reviewReceipt: r.reviewReceipt,
        verdict: r.verdict,
      },
    };
  }
  if (kindDesc.value === "accept") {
    const fields = snapshotDataFields(c, ["kind", "id", "candidate", "predecessor", "epoch", "reviewReceipt", "revision", "acceptanceReceipt", "authorityReceipt"]);
    if (!fields || !opaque(fields.id) || !hex(fields.candidate) || (fields.predecessor !== null && !hex(fields.predecessor)) ||
        typeof fields.epoch !== "number" || !validEpoch(fields.epoch) ||
        !hex(fields.reviewReceipt) || !hex(fields.revision) || !hex(fields.acceptanceReceipt) || !hex(fields.authorityReceipt) ||
        fields.reviewReceipt === fields.acceptanceReceipt || fields.acceptanceReceipt === fields.authorityReceipt || fields.reviewReceipt === fields.authorityReceipt) return null;
    return {
      kind: "accept",
      id: fields.id,
      candidate: fields.candidate,
      predecessor: fields.predecessor,
      epoch: fields.epoch,
      reviewReceipt: fields.reviewReceipt,
      revision: fields.revision,
      acceptanceReceipt: fields.acceptanceReceipt,
      authorityReceipt: fields.authorityReceipt,
    };
  }
  if (kindDesc.value === "correction") {
    const fields = snapshotDataFields(c, ["kind", "id", "target", "noticeReceipt", "authorityReceipt", "correction", "replacement"]);
    if (!fields || !opaque(fields.id) || !hex(fields.noticeReceipt) || !hex(fields.authorityReceipt) ||
        fields.noticeReceipt === fields.authorityReceipt) return null;
    const target = snapshotPin(fields.target);
    if (!target) return null;
    if (fields.correction === "retracted") {
      if (fields.replacement !== null) return null;
      return {
        kind: "correction",
        id: fields.id,
        target,
        noticeReceipt: fields.noticeReceipt,
        authorityReceipt: fields.authorityReceipt,
        correction: "retracted",
        replacement: null,
      };
    }
    if (fields.correction === "superseded") {
      const replacement = snapshotPin(fields.replacement);
      if (!replacement || pinKey(target) === pinKey(replacement)) return null;
      return {
        kind: "correction",
        id: fields.id,
        target,
        noticeReceipt: fields.noticeReceipt,
        authorityReceipt: fields.authorityReceipt,
        correction: "superseded",
        replacement,
      };
    }
  }
  return null;
}
function transition(state: RecipientState, c: RecipientCommand): RecipientTransition {
  const predecessor = state.accepted?.revision ?? null;
  if (c.kind === "review") {
    const r = c.review;
    if (r.predecessor !== predecessor || r.epoch !== state.epoch) return refusal(state,"stale");
    // The genesis check binds the first review to the recipient's genesis, as amended by
    // authorized corrections. The source pins stay bound until the first acceptance: a
    // correction bumps the epoch, so gating them on epoch === 0 let a correction retire
    // the guard and smuggle in any source pins. The candidate is bound only while the
    // genesis is unamended (epoch 0): a pre-acceptance correction changes the genesis
    // sources, so the candidate built from them (for example the exact bytes of a
    // superseded source) must be rebuilt, or a supersede bricks the recipient.
    // A candidate built from the genesis before such a correction (the original one, or
    // a reviewed one the correction fenced) is stale and stays refused.
    if (!state.accepted && ((state.epoch === 0 && r.candidate !== state.initialCandidate) ||
      retired(state).includes(r.candidate) || !samePins(r.sources,state.initialSources))) return refusal(state,"invalid");
    if (intersects(r.sources,state.blocked)) return refusal(state,"quarantined");
    // Overwriting the pending candidate must not erase it from the fence a
    // later correction applies: only the pending candidate was retired, so a
    // candidate reviewed and then overwritten could be re-presented after the
    // correction with the amended sources and accepted, even though it was
    // built from the superseded genesis. Remember it until that correction
    // (or an acceptance) settles which candidates are stale.
    const supersededCandidates = !state.accepted && state.pending && state.pending.candidate !== r.candidate
      ? [...new Set([...superseded(state), state.pending.candidate])].sort()
      : state.supersededCandidates;
    return { next: { ...state, pending: r, known: union(state.known,r.sources),
      ...(supersededCandidates ? { supersededCandidates } : {}) }, reply: { state: "reviewed", candidate: r.candidate } };
  }
  if (c.kind === "accept") {
    const r = state.pending;
    if (!r || c.predecessor !== predecessor || c.predecessor !== r.predecessor || c.epoch !== state.epoch || c.epoch !== r.epoch || c.candidate !== r.candidate || c.reviewReceipt !== r.reviewReceipt || c.revision === predecessor) return refusal(state,"stale");
    if (r.verdict !== "supports") return refusal(state,"invalid");
    if (intersects(r.sources,state.blocked)) return refusal(state,"quarantined");
    const accepted = { ...r, revision: c.revision, acceptanceReceipt: c.acceptanceReceipt, authorityReceipt: c.authorityReceipt };
    const { supersededCandidates: _settled, vacatedGenesisSources: _vacated, ...rest } = state;
    return { next: { ...rest, accepted, pending: null }, reply: { state: "accepted", revision: c.revision } };
  }
  if (!intersects(state.known,[c.target])) return refusal(state,"unrelated");
  // A valid correction always blocks its target. Do not install a replacement
  // already blocked by an earlier notice. Removing an active genesis pin
  // without an admissible replacement leaves a vacancy, not authority to
  // revive an arbitrary historical pin.
  const replacement = c.correction === "superseded" && c.replacement &&
    !intersects(state.blocked,[c.replacement]) ? c.replacement : null;
  const activeGenesisTarget = !state.accepted && intersects(state.initialSources,[c.target]);
  const vacancies = state.vacatedGenesisSources ?? [];
  // A legacy singleton with exactly one prior retraction is unambiguous.
  // Other legacy histories need an authenticated journal reconstruction;
  // "known" alone cannot distinguish a vacated genesis from an old branch.
  const legacyVacancy = state.vacatedGenesisSources === undefined && state.epoch === 1 &&
    state.known.length === 1 && samePins(state.known,[c.target]) &&
    state.blocked.length === 1 && samePins(state.blocked,[c.target]) &&
    retired(state).includes(state.initialCandidate);
  const restoreVacancy = !state.accepted && state.initialSources.length === 0 &&
    replacement !== null && intersects(state.blocked,[c.target]) &&
    (intersects(vacancies,[c.target]) || legacyVacancy);
  const blocked = union(state.blocked,[c.target]);
  const active = state.accepted?.sources ?? state.initialSources;
  const newlyAffected = activeGenesisTarget || restoreVacancy || (!intersects(state.blocked,[c.target]) &&
    (intersects(active,[c.target]) || !!state.pending && intersects(state.pending.sources,[c.target])));
  if (newlyAffected && state.epoch === Number.MAX_SAFE_INTEGER) throw Error("RECIPIENT_EPOCH_EXHAUSTED");
  // A pre-acceptance correction amends the genesis the guard above enforces: a superseded
  // genesis source is replaced by its authorized replacement, a retracted one is dropped.
  // Without this, the amended genesis could never be reviewed (the guard would demand the
  // original pins, one of which is now blocked), so a legitimate supersede would brick the
  // recipient. Post-acceptance the genesis guard is off and initialSources is never read
  // (active comes from the accepted sources), so no update is needed there.
  let initialSources = state.initialSources;
  // A supersede's replacement must be known whether or not it amends the
  // genesis: otherwise a later correction retracting it is refused as
  // unrelated, the pin is never blocked, and a post-acceptance review with
  // it can be accepted with a retracted pin.
  const known = c.correction === "superseded" && c.replacement
    ? union(state.known, [c.replacement])
    : state.known;
  let vacatedGenesisSources = state.vacatedGenesisSources;
  if (activeGenesisTarget || restoreVacancy) {
    initialSources = state.initialSources.filter(pin => pinKey(pin) !== pinKey(c.target));
    if (replacement !== null) {
      initialSources = union(initialSources,[replacement]);
      if (vacatedGenesisSources !== undefined || restoreVacancy) {
        vacatedGenesisSources = vacancies.filter(pin => pinKey(pin) !== pinKey(c.target));
      }
    } else {
      vacatedGenesisSources = union(vacancies,[c.target]);
    }
  }
  // Before acceptance, a correction that affects the genesis or the pending review makes
  // the candidates built from those sources stale: the rebuilt candidate must differ.
  const retiredCandidates = !state.accepted && newlyAffected
    ? [...new Set([...retired(state), state.initialCandidate, ...superseded(state),
        ...(state.pending ? [state.pending.candidate] : [])])].sort()
    : state.retiredCandidates;
  let next: RecipientState = { ...state, blocked, initialSources, known, epoch: state.epoch + (newlyAffected ? 1 : 0), pending: newlyAffected ? null : state.pending,
    ...(retiredCandidates ? { retiredCandidates } : {}),
    ...(vacatedGenesisSources !== undefined ? { vacatedGenesisSources } : {}) };
  if (!state.accepted && newlyAffected) {
    const { supersededCandidates: _merged, ...rest } = next;
    next = rest;
  }
  return { next, reply: { state: "correction_recorded", quarantined: recipientLocalReuse(next) === null } };
}
/** The durable port owns the original, not this process. Lost acknowledgements
 * propagate; retry with the same scope and exact command. A historical accepted
 * reply does not establish current usability. */
export async function applyRecipientCommand(port: KnowledgeRecipientPort, scope: RecipientScope, input: RecipientCommand): Promise<RecipientReply> {
  const clonedScope = safeClone(scope), clonedInput = safeClone(input);
  if (!clonedScope.ok || !clonedInput.ok) return { state: "refused", reason: "invalid" };
  const s = snapshotScope(clonedScope.value);
  const c = snapshotCommand(clonedInput.value);
  if (!s || !c) return { state: "refused", reason: "invalid" };
  const [key,fingerprint] = commandIdentity(c);
  return port.transact(structuredClone(s),structuredClone(c),key,fingerprint,state => transition(state,structuredClone(c)));
}
