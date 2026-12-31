import * as v from 'valibot';
import { MonidAdmissionError, type MonidAdmissionGate, type MonidPrincipal, type MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, sha256Digest } from './monid-http-adapter.ts';
import type { MonidRunStore } from './monid-run-lifecycle.ts';

/**
 * From a finished Monid run to reviewed room work (Monid program M08, Spawn issue #1129).
 *
 * Four records stay separate: what the provider returned, the files that came with
 * it, a named reviewer's decision about exactly those bytes, and what the room
 * then accepts as knowledge. None of them follows from the one before by itself.
 *
 * Everything the provider wrote is data. It is stored, hashed and shown to a
 * reviewer; nothing here reads it for instructions, permissions or identities.
 */
const identifier = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const mime = v.pipe(v.string(), v.regex(/^[a-z]+\/[a-z0-9][a-z0-9.+-]{0,99}$/));
const prose = v.pipe(v.string(), v.maxLength(2048), v.check((text) => /[\p{L}\p{N}]/u.test(text) && !/[\p{Cf}\p{Cs}\p{Co}]|[^\P{Cc}\n\t]/u.test(text), 'NOT_VISIBLE'));

export class MonidEvidenceError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidEvidenceError'; this.code = code; }
}
function refuse(code: string): never { throw new MonidEvidenceError(code); }
function need(condition: boolean, code: string): asserts condition { if (!condition) refuse(code); }
function parse<const S extends v.GenericSchema>(schema: S, value: unknown, code: string): v.InferOutput<S> {
  const result = v.safeParse(schema, value);
  return result.success ? result.output : refuse(code);
}

/** One file the output names. `name` is stable across reads of the same run; the URL is not. */
export interface MonidArtifactClaim {
  name: string; url: string; required: boolean; types: readonly string[]; maxBytes: number;
  /** The licence or terms the provider states, as text. Null when it states none. */
  license: string | null;
  /** False when the terms do not let us keep a copy. The file is then a stated gap. */
  retainable: boolean;
}
export type MonidOutputReading =
  | { valid: true; normalized: unknown; empty: boolean; limitations: readonly string[]; artifacts: readonly MonidArtifactClaim[] }
  | { valid: false; problem: string };
/** A tool-specific reading of one output contract. Written and reviewed by us, not by the provider. */
export interface MonidOutputContract {
  contractId: string;
  /** What this stage accepts, from its own requirement. The reviewer judges against it. */
  acceptance: string;
  read(output: unknown): MonidOutputReading;
}

const claimSchema = v.pipe(v.array(v.strictObject({
  name: identifier, url: v.pipe(v.string(), v.maxLength(8192)), required: v.boolean(),
  types: v.pipe(v.array(mime), v.minLength(1), v.maxLength(16)), maxBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(1_000_000_000)),
  license: v.nullable(prose), retainable: v.boolean(),
})), v.maxLength(64), v.check((items) => new Set(items.map((item) => item.name)).size === items.length, 'DUPLICATE'));

/** What the host's fetcher returns. It must refuse redirects and private addresses itself. */
export interface MonidFetchedFile { status: number; contentType: string | null; body: AsyncIterable<Uint8Array> }
export interface MonidEvidencePorts {
  gate: Pick<MonidAdmissionGate, 'fetchArtifact' | 'readRun'>;
  runs: Pick<MonidRunStore, 'take' | 'load'>;
  /** The contract of the run's own route and stage. The caller cannot pick a softer one. */
  contractFor(scope: MonidRetainedScope): MonidOutputContract | undefined;
  fetchFile(url: string): Promise<MonidFetchedFile>;
  /** Bytes by key. Keys are per evidence, so deleting one record never takes another's file. */
  blobs: { put(key: string, bytes: Uint8Array): Promise<void>; get(key: string): Promise<Uint8Array | null>; delete(key: string): Promise<void> };
  /** The rest are synchronous reads and writes in the same database, called inside a transaction. */
  workIsCurrent(scope: MonidRetainedScope): boolean;
  mayReview(principal: MonidPrincipal, scope: MonidRetainedScope): boolean;
  /** May whoever started this run also judge it? For a person working alone, never for an agent. Left out: no. */
  mayReviewOwn?(principal: MonidPrincipal, scope: MonidRetainedScope): boolean;
  /** Move the originating stage on. Called at most once for each stage revision. */
  advanceStage(scope: MonidRetainedScope, acceptance: { evidenceId: string; subjectDigest: string }): void;
  mayShare(principal: MonidPrincipal, scope: MonidRetainedScope, toRoomId: string): boolean;
}

export interface MonidArtifact {
  name: string; required: boolean;
  /** `missing` keeps its reason: unavailable bytes are a stated gap, not silence. */
  state: 'wanted' | 'stored' | 'missing' | 'erased';
  digest: string | null; bytes: number | null; contentType: string | null; license: string | null; origin: string; retrievedAtMs: number | null; problem: string | null;
}
export interface MonidEvidence {
  evidenceId: string;
  scope: MonidRetainedScope;
  outputContract: string;
  acceptance: string;
  /** Digest of exactly what Monid returned. Kept even after the content is erased. */
  originalDigest: string;
  original: unknown;
  reading: { valid: boolean; problem: string | null; empty: boolean; limitations: string[] };
  normalized: unknown;
  artifacts: MonidArtifact[];
  /** Everything a review covers. A changed file or revision is another subject. */
  subjectDigest: string;
  review: { decision: MonidReviewDecision; reviewer: string; subjectDigest: string; reasons: string; atMs: number } | null;
  erased: boolean;
}
export type MonidReviewDecision = 'accepted' | 'revision-needed' | 'rejected';
export type MonidReuse = 'this-stage' | 'this-room';

/** First bytes that a declared type must have. Types not listed are accepted as text or opaque only if the contract names them. */
const MAGIC: Record<string, readonly number[][]> = {
  'image/png': [[0x89, 0x50, 0x4e, 0x47]], 'image/jpeg': [[0xff, 0xd8, 0xff]], 'image/gif': [[0x47, 0x49, 0x46, 0x38]],
  'application/pdf': [[0x25, 0x50, 0x44, 0x46]], 'application/zip': [[0x50, 0x4b, 0x03, 0x04]],
};

/**
 * An SVG is kept only as a still picture: no script, event handler, embedded page,
 * entity or outside address. A doubtful file is refused, not cleaned, so that the
 * bytes a reviewer accepts are the bytes the provider made.
 *
 * Everything is looked for twice: as written, and with character references such as
 * `&#114;` read as a browser would read them.
 */
function stillPicture(bytes: Uint8Array): 'ok' | 'CONTENT_MISMATCH' | 'ACTIVE_CONTENT' {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); } catch { return 'CONTENT_MISMATCH'; }
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>[]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s/>]/i.test(text)) return 'CONTENT_MISMATCH';
  // XML knows five names. Any other one needs an entity from outside this file.
  if (/<!ENTITY|<!DOCTYPE[^>]*\[|<\?xml-stylesheet|&(?!(?:amp|lt|gt|quot|apos);)[a-z][\w.-]*;/i.test(text)) return 'ACTIVE_CONTENT';
  return moves(text) || moves(plainText(text)) ? 'ACTIVE_CONTENT' : 'ok';
}
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
/** One reading of the character references. Their last semicolon may be missing, as HTML allows. */
const plainText = (text: string): string => text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|(amp|lt|gt|quot|apos));?/gi, (_all, hex?: string, decimal?: string, known?: string) => {
  if (known !== undefined) return NAMED[known.toLowerCase()]!;
  const point = hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal);
  return point <= 0x10ffff ? String.fromCodePoint(point) : '\ufffd';
});
/** Whether anything in this SVG text could run, load or change an address. */
function moves(text: string): boolean {
  if (/<\s*(?:[\w.-]+:)?(?:script|foreignObject|iframe|object|embed|audio|video|handler|listener)\b/i.test(text)) return true;
  if (/[\s/"']on[a-z]+\s*=/i.test(text) || /attributeName\s*=\s*["']?\s*(?:on|style|src|(?:[\w.-]+:)?href)/i.test(text)) return true;
  const inside = /^(?:#|data:image\/(?:png|jpeg|gif|webp);base64,)/i;
  for (const [, double, single, bare] of text.matchAll(/(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi)) if (!inside.test((double ?? single ?? bare ?? '').trim())) return true;
  for (const [, address] of text.matchAll(/url\(\s*(?:["']|&quot;|&apos;)?([^)]*)/gi)) if (!inside.test(address!.trim())) return true;
  // `image-set("https://…")` loads an address without `url(`. A CSS escape
  // can spell any of the above. This lexical filter cannot reliably isolate
  // style bodies from XML attributes, comments, CDATA or decoded quotes, so
  // reject *any* backslash in a document containing CSS. A doubtful file is
  // refused, not cleaned, even if the backslash belongs to a plain text label.
  if (/@import|image-set\(/i.test(text)) return true;
  if (text.includes('\\') && /<\s*(?:[\w.-]+:)?style\b|[\s/"'](?:[\w.-]+:)?style\s*=/i.test(text)) return true;
  return false;
}

/** The headers a host must send with a stored file. An SVG opened by itself is a page, so it may load and run nothing. */
export const monidFileHeaders = (contentType: string): Record<string, string> => ({
  'content-type': contentType, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  'content-disposition': /^image\/(?:png|jpeg|gif|webp)$/.test(contentType) ? 'inline' : 'attachment',
});

/** How long one file may take, from the request to its last byte. */
export const MONID_FILE_TIMEOUT_MS = 60_000;

async function digestOf(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export class MonidEvidenceDesk {
  private readonly sql: MonidSql;
  private readonly ports: MonidEvidencePorts;
  private readonly now: () => number;
  private readonly fileTimeoutMs: number;

  constructor(sql: MonidSql, ports: MonidEvidencePorts, options: { now?: () => number; fileTimeoutMs?: number } = {}) {
    this.sql = sql;
    this.ports = ports;
    this.fileTimeoutMs = options.fileTimeoutMs ?? MONID_FILE_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_evidence (
      evidence_id TEXT PRIMARY KEY, scope_json TEXT NOT NULL, output_contract TEXT NOT NULL, acceptance TEXT NOT NULL, original_digest TEXT NOT NULL,
      original_json TEXT, reading_json TEXT NOT NULL, normalized_json TEXT, review_json TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_artifacts (
      evidence_id TEXT NOT NULL, name TEXT NOT NULL, claim_json TEXT NOT NULL, state TEXT NOT NULL, digest TEXT, bytes INTEGER,
      content_type TEXT, origin TEXT NOT NULL, retrieved_ms INTEGER, problem TEXT, PRIMARY KEY (evidence_id, name))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_stage_advances (stage_key TEXT PRIMARY KEY, evidence_id TEXT NOT NULL)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS monid_knowledge (
      knowledge_id TEXT PRIMARY KEY, evidence_id TEXT NOT NULL, room_id TEXT NOT NULL, subject_digest TEXT NOT NULL,
      statement TEXT, statement_digest TEXT NOT NULL, reuse TEXT NOT NULL, accepted_by TEXT NOT NULL, accepted_ms INTEGER NOT NULL, withdrawn TEXT)`);
  }

  private rows(query: string, ...bindings: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...bindings)); }

  /**
   * Take a finished run into evidence, once. The run is marked as taken and the
   * evidence is written in one transaction. Nothing is accepted here.
   */
  open(originalId: string): MonidEvidence | { notReady: string } {
    return this.sql.transaction(() => {
      const existing = this.find(originalId);
      if (existing !== null) return existing;
      const run = this.ports.runs.load(originalId) ?? refuse('MONID_EVIDENCE_UNKNOWN');
      const contract = this.ports.contractFor(structuredClone(run.scope)) ?? refuse('MONID_CONTRACT_UNKNOWN');
      const outputContract = parse(identifier, contract.contractId, 'MONID_CONTRACT_UNKNOWN');
      const acceptance = parse(prose, contract.acceptance, 'MONID_CONTRACT_UNKNOWN');
      const taken = this.ports.runs.take(originalId);
      if (taken.status !== 'taken') return { notReady: taken.status };
      // Failed, stopped and superseded runs keep their own history in M07.
      if (taken.disposition !== 'ready-for-review') return { notReady: taken.disposition };
      const original = canonicalJson(taken.result);
      const reading = this.read(contract, (taken.result as { output: unknown }).output);
      this.sql.exec('INSERT INTO monid_evidence VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)', originalId, canonicalJson(run.scope), outputContract, acceptance,
        sha256Digest(original), original, JSON.stringify(reading.summary), reading.normalized);
      for (const claim of reading.claims) {
        this.sql.exec(`INSERT INTO monid_artifacts VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?)`, originalId, claim.name,
          JSON.stringify(claim), claim.retainable ? 'wanted' : 'missing', originOf(claim.url), claim.retainable ? null : 'NOT_RETAINABLE');
      }
      return this.find(originalId)!;
    });
  }

  private read(contract: MonidOutputContract, output: unknown) {
    const bad = (problem: string) => ({ summary: { valid: false, problem, empty: false, limitations: [] as string[] }, normalized: null, claims: [] as v.InferOutput<typeof claimSchema> });
    try {
      const found = contract.read(structuredClone(output));
      if (!found.valid) return bad(v.is(identifier, found.problem) ? found.problem : 'OUTPUT_INVALID');
      const claims = v.safeParse(claimSchema, found.artifacts);
      if (!claims.success) return bad('ARTIFACT_LIST_INVALID');
      return { summary: { valid: true, problem: null, empty: found.empty, limitations: [...found.limitations] }, normalized: canonicalJson(found.normalized), claims: claims.output };
    } catch { return bad('OUTPUT_UNREADABLE'); }
  }

  load(evidenceId: string): MonidEvidence | null { return this.find(evidenceId); }

  private find(evidenceId: string): MonidEvidence | null {
    const [row] = this.rows('SELECT * FROM monid_evidence WHERE evidence_id = ?', evidenceId);
    if (row === undefined) return null;
    const artifacts = this.rows('SELECT * FROM monid_artifacts WHERE evidence_id = ? ORDER BY name', evidenceId).map((item): MonidArtifact => {
      const claim = JSON.parse(item['claim_json'] as string) as MonidArtifactClaim;
      return {
      name: item['name'] as string, required: claim.required, license: claim.license,
      state: item['state'] as MonidArtifact['state'], digest: item['digest'] as string | null, bytes: item['bytes'] as number | null,
      contentType: item['content_type'] as string | null, origin: item['origin'] as string, retrievedAtMs: item['retrieved_ms'] as number | null, problem: item['problem'] as string | null,
    }; });
    const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
    const review = JSON.parse((row['review_json'] as string | null) ?? 'null') as MonidEvidence['review'];
    const erased = row['original_json'] === null;
    return {
      evidenceId, scope, outputContract: row['output_contract'] as string, acceptance: row['acceptance'] as string, originalDigest: row['original_digest'] as string,
      original: erased ? null : JSON.parse(row['original_json'] as string) as unknown, reading: JSON.parse(row['reading_json'] as string) as MonidEvidence['reading'],
      normalized: JSON.parse((row['normalized_json'] as string | null) ?? 'null') as unknown, artifacts, review, erased,
      subjectDigest: sha256Digest(canonicalJson(['spawn.monid-review-subject.v1', evidenceId, row['original_digest'], row['output_contract'], row['acceptance'], scope.requestDigest,
        scope.roomId, scope.stageId, scope.workflowRevision, scope.stageRevision, artifacts.map((item) => [item.name, item.digest, item.bytes, item.contentType, item.license])])),
    };
  }
  private must(evidenceId: string): MonidEvidence { return this.find(evidenceId) ?? refuse('MONID_EVIDENCE_UNKNOWN'); }

  /**
   * Copy the files the output names, before their links expire. A link that has
   * already expired is refreshed once by reading the same run again; the file must
   * be named the same there. What cannot be fetched is recorded as missing. `only`
   * leaves the other files as they are.
   */
  async importArtifacts(principal: MonidPrincipal, evidenceId: string, only?: readonly string[]): Promise<MonidEvidence> {
    const evidence = this.must(evidenceId);
    need(evidence.review === null, 'MONID_ALREADY_REVIEWED');
    need(!evidence.erased, 'MONID_CONTENT_ERASED');
    for (const row of this.rows(`SELECT name, claim_json FROM monid_artifacts WHERE evidence_id = ? AND state IN ('wanted','missing') ORDER BY name`, evidenceId)) {
      const claim = JSON.parse(row['claim_json'] as string) as MonidArtifactClaim;
      if (!claim.retainable || only?.includes(claim.name) === false) continue;
      let result = await this.fetch(principal, evidenceId, claim);
      if (result.problem === 'LINK_EXPIRED') {
        const fresh = await this.refresh(principal, evidence, claim.name);
        if (fresh !== undefined) result = await this.fetch(principal, evidenceId, { ...claim, url: fresh });
      }
      if (result.code !== undefined) refuse(result.code);
      const stored = 'digest' in result ? result.digest : null;
      if ('digest' in result) await this.ports.blobs.put(blobKey(evidenceId, result.digest), result.bytes);
      this.sql.transaction(() => {
        // A review made meanwhile covers the files as they were. Leave them.
        if (this.must(evidenceId).review !== null) return;
        if ('digest' in result) {
          this.sql.exec(`UPDATE monid_artifacts SET state = 'stored', digest = ?, bytes = ?, content_type = ?, origin = ?, retrieved_ms = ?, problem = NULL, claim_json = json_set(claim_json, '$.url', '')
            WHERE evidence_id = ? AND name = ? AND state IN ('wanted','missing')`, result.digest, result.bytes.length, result.contentType, result.origin, this.now(), evidenceId, claim.name);
        } else {
          this.sql.exec(`UPDATE monid_artifacts SET state = 'missing', problem = ? WHERE evidence_id = ? AND name = ? AND state IN ('wanted','missing')`,
            result.problem, evidenceId, claim.name);
        }
      });
      // Reviewed, erased or already stored meanwhile: do not leave a stray copy.
      if (stored !== null && !this.must(evidenceId).artifacts.some((item) => item.state === 'stored' && item.digest === stored)) {
        await this.ports.blobs.delete(blobKey(evidenceId, stored));
      }
    }
    return this.must(evidenceId);
  }

  private async fetch(principal: MonidPrincipal, evidenceId: string, claim: MonidArtifactClaim): Promise<
    { problem: null; bytes: Uint8Array; digest: string; contentType: string; origin: string; code?: undefined } | { problem: string; code?: string }> {
    let expire = (): void => {};
    const late = new Promise<never>((_resolve, reject) => { expire = () => reject(new Error('FILE_TIMEOUT')); });
    late.catch(() => {});
    const timer = setTimeout(() => expire(), this.fileTimeoutMs);
    let body: AsyncIterator<Uint8Array> | undefined;
    try {
      const file = await Promise.race([this.ports.gate.fetchArtifact(principal, evidenceId, claim.url, (url) => this.ports.fetchFile(url)), late]);
      if ([401, 403, 404, 410].includes(file.status)) return { problem: 'LINK_EXPIRED' };
      if (file.status !== 200) return { problem: 'FETCH_FAILED' };
      const contentType = (file.contentType ?? '').split(';')[0]!.trim().toLowerCase();
      if (!claim.types.includes(contentType)) return { problem: 'TYPE_NOT_ALLOWED' };
      const chunks: Uint8Array[] = [];
      let size = 0;
      // Counted while reading: a declared length is only a claim.
      body = file.body[Symbol.asyncIterator]();
      for (let next = await Promise.race([body.next(), late]); next.done !== true; next = await Promise.race([body.next(), late])) {
        const chunk = next.value;
        size += chunk.length;
        if (size > claim.maxBytes) return { problem: 'TOO_LARGE' };
        chunks.push(chunk);
      }
      if (size === 0) return { problem: 'EMPTY_FILE' };
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.length; }
      const magic = MAGIC[contentType];
      if (magic !== undefined && !magic.some((start) => start.every((byte, index) => bytes[index] === byte))) return { problem: 'CONTENT_MISMATCH' };
      if (contentType === 'image/svg+xml') { const found = stillPicture(bytes); if (found !== 'ok') return { problem: found }; }
      return { problem: null, bytes, digest: await digestOf(bytes), contentType, origin: originOf(claim.url) };
    } catch (error) {
      // The gate's refusal is about permission or a bad address, not about the file.
      if (error instanceof MonidAdmissionError && error.code !== 'MONID_ARTIFACT_FETCH_FAILED') {
        return error.code === 'MONID_ARTIFACT_URL_INVALID' || error.code === 'MONID_DESTINATION_NOT_ALLOWED'
          ? { problem: 'ADDRESS_NOT_ALLOWED' } : { problem: 'NOT_ALLOWED', code: error.code };
      }
      return { problem: 'FETCH_FAILED' };
    } finally {
      clearTimeout(timer);
      // Close a body we stopped reading. A stalled one may never answer, so nobody waits for it.
      try { void body?.return?.()?.catch(() => {}); } catch { /* already closed */ }
    }
  }

  private async refresh(principal: MonidPrincipal, evidence: MonidEvidence, name: string): Promise<string | undefined> {
    try {
      const again = await this.ports.gate.readRun(principal, evidence.evidenceId);
      if ('withheld' in again || again.kind !== 'completed') return undefined;
      const contract = this.ports.contractFor(structuredClone(evidence.scope));
      return contract?.contractId !== evidence.outputContract ? undefined : this.read(contract, again.output).claims.find((item) => item.name === name)?.url;
    } catch { return undefined; }
  }

  /** The host's own rule, and never the actor that started the run unless the host says that it may. */
  private judge(principal: MonidPrincipal, scope: MonidRetainedScope): void {
    need(principal.ownerId === scope.ownerId && this.ports.mayReview(principal, structuredClone(scope)), 'MONID_REVIEW_DENIED');
    need(principal.actorId !== scope.actorId || this.ports.mayReviewOwn?.(principal, structuredClone(scope)) === true, 'MONID_REVIEW_OWN_WORK');
  }

  /** The stored bytes, checked against their digest on every read. */
  async readArtifact(evidenceId: string, name: string): Promise<Uint8Array> {
    const artifact = this.must(evidenceId).artifacts.find((item) => item.name === name);
    if (artifact?.state !== 'stored' || artifact.digest === null) return refuse('MONID_ARTIFACT_UNAVAILABLE');
    const bytes = await this.ports.blobs.get(blobKey(evidenceId, artifact.digest));
    if (bytes === null) return refuse('MONID_ARTIFACT_UNAVAILABLE');
    need(await digestOf(bytes) === artifact.digest, 'MONID_ARTIFACT_CHANGED');
    return bytes;
  }

  /**
   * Record a reviewer's decision about one exact subject. Accepting moves the
   * originating stage on, in the same transaction, if it is still current. The
   * other decisions are history: a new try needs its own admission and budget.
   */
  review(principal: MonidPrincipal, input: { evidenceId: string; subjectDigest: string; decision: MonidReviewDecision; meetsAcceptance: boolean; reasons: string }): MonidEvidence {
    const { evidenceId, subjectDigest, decision, meetsAcceptance, reasons } = parse(v.strictObject({
      evidenceId: identifier, subjectDigest: v.string(), decision: v.picklist(['accepted', 'revision-needed', 'rejected']), meetsAcceptance: v.boolean(), reasons: prose,
    }), input, 'MONID_REVIEW_INVALID');
    return this.sql.transaction(() => {
      const evidence = this.must(evidenceId);
      const { scope } = evidence;
      this.judge(principal, scope);
      if (evidence.review !== null) {
        // The same answer again is harmless; another answer is not a correction.
        need(evidence.review.decision === decision && evidence.review.subjectDigest === subjectDigest, 'MONID_ALREADY_REVIEWED');
        return evidence;
      }
      need(!evidence.erased, 'MONID_CONTENT_ERASED');
      need(evidence.subjectDigest === subjectDigest, 'MONID_REVIEW_SUBJECT_CHANGED');
      if (decision === 'accepted') {
        need(evidence.reading.valid, 'MONID_OUTPUT_INVALID');
        need(meetsAcceptance, 'MONID_ACCEPTANCE_NOT_MET');
        need(evidence.artifacts.every((item) => !item.required || item.state === 'stored'), 'MONID_ARTIFACT_MISSING');
        need(this.ports.workIsCurrent(structuredClone(scope)), 'MONID_STAGE_SUPERSEDED');
        const stageKey = canonicalJson([scope.ownerId, scope.roomId, scope.stageId, scope.workflowRevision, scope.stageRevision]);
        need(this.rows('SELECT 1 FROM monid_stage_advances WHERE stage_key = ?', stageKey).length === 0, 'MONID_STAGE_ALREADY_ADVANCED');
        this.sql.exec('INSERT INTO monid_stage_advances VALUES (?, ?)', stageKey, evidenceId);
        this.ports.advanceStage(structuredClone(scope), { evidenceId, subjectDigest });
      }
      this.sql.exec('UPDATE monid_evidence SET review_json = ? WHERE evidence_id = ?',
        JSON.stringify({ decision, reviewer: principal.actorId, subjectDigest, reasons, atMs: this.now() }), evidenceId);
      return this.must(evidenceId);
    });
  }

  /**
   * Accept one statement as room knowledge. A separate act from accepting the
   * work: the person writes the statement and says how far it may be reused.
   */
  acceptKnowledge(principal: MonidPrincipal, input: { evidenceId: string; statement: string; reuse: MonidReuse }): string {
    const { evidenceId, statement, reuse } = parse(v.strictObject({ evidenceId: identifier, statement: prose, reuse: v.picklist(['this-stage', 'this-room']) }), input, 'MONID_KNOWLEDGE_INVALID');
    return this.sql.transaction(() => {
      const evidence = this.must(evidenceId);
      this.judge(principal, evidence.scope);
      need(evidence.review?.decision === 'accepted', 'MONID_NOT_ACCEPTED');
      need(!evidence.erased, 'MONID_CONTENT_ERASED');
      const statementDigest = sha256Digest(statement);
      const id = `knowledge-${sha256Digest(canonicalJson([evidenceId, statementDigest])).slice(7, 47)}`;
      this.sql.exec('INSERT INTO monid_knowledge VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL) ON CONFLICT (knowledge_id) DO NOTHING', id, evidenceId, evidence.scope.roomId,
        evidence.subjectDigest, statement, statementDigest, reuse, principal.actorId, this.now());
      return id;
    });
  }

  /** What one stage of one room may use. Withdrawn statements are left out. */
  knowledgeFor(ownerId: string, roomId: string, stageId: string): Array<{ knowledgeId: string; statement: string; evidenceId: string; subjectDigest: string; reuse: MonidReuse }> {
    return this.rows('SELECT * FROM monid_knowledge WHERE room_id = ? AND withdrawn IS NULL AND statement IS NOT NULL ORDER BY rowid', roomId).filter((row) => {
      const { scope } = this.must(row['evidence_id'] as string);
      return scope.ownerId === ownerId && (row['reuse'] === 'this-room' || scope.stageId === stageId);
    }).map((row) => ({ knowledgeId: row['knowledge_id'] as string, statement: row['statement'] as string, evidenceId: row['evidence_id'] as string,
      subjectDigest: row['subject_digest'] as string, reuse: row['reuse'] as MonidReuse }));
  }

  /** Stop using a statement. The record and the reason stay. */
  withdrawKnowledge(principal: MonidPrincipal, knowledgeId: string, reason: string): void {
    const why = parse(prose, reason, 'MONID_KNOWLEDGE_INVALID');
    this.sql.transaction(() => {
      const [row] = this.rows('SELECT evidence_id FROM monid_knowledge WHERE knowledge_id = ?', knowledgeId);
      if (row === undefined) return refuse('MONID_KNOWLEDGE_UNKNOWN');
      const { scope } = this.must(row['evidence_id'] as string);
      need(principal.ownerId === scope.ownerId && this.ports.mayReview(principal, structuredClone(scope)), 'MONID_REVIEW_DENIED');
      this.sql.exec('UPDATE monid_knowledge SET withdrawn = ? WHERE knowledge_id = ? AND withdrawn IS NULL', why, knowledgeId);
    });
  }

  /**
   * What another room may be given: the named files of accepted work and who made
   * them. No account, tenant, credential, request, raw output or other file.
   */
  share(principal: MonidPrincipal, evidenceId: string, names: readonly string[], toRoomId: string) {
    return this.sql.transaction(() => {
      const { scope, review, artifacts, subjectDigest } = this.must(evidenceId);
      need(principal.ownerId === scope.ownerId && this.ports.mayShare(principal, structuredClone(scope), toRoomId), 'MONID_SHARE_DENIED');
      need(review?.decision === 'accepted', 'MONID_NOT_ACCEPTED');
      need(names.length > 0 && new Set(names).size === names.length, 'MONID_SHARE_INVALID');
      return {
        toRoomId, from: { roomId: scope.roomId, stageId: scope.stageId, actorId: scope.actorId, reviewer: review.reviewer, subjectDigest },
        artifacts: names.map((name) => {
          const item = artifacts.find((artifact) => artifact.name === name && artifact.state === 'stored') ?? refuse('MONID_ARTIFACT_UNAVAILABLE');
          return { name, digest: item.digest!, bytes: item.bytes!, contentType: item.contentType!, license: item.license, origin: item.origin, retrievedAtMs: item.retrievedAtMs! };
        }),
      };
    });
  }

  /**
   * Remove the content under a retention or deletion rule. Digests, origins, the
   * review and the fact of removal stay, so history can still be checked.
   */
  async erase(evidenceId: string): Promise<void> {
    const digests = this.sql.transaction(() => {
      const evidence = this.must(evidenceId);
      this.sql.exec(`UPDATE monid_evidence SET original_json = NULL, normalized_json = NULL, reading_json = json_set(reading_json, '$.limitations', json('[]')) WHERE evidence_id = ?`, evidenceId);
      this.sql.exec(`UPDATE monid_artifacts SET state = 'erased', claim_json = json_set(claim_json, '$.url', '') WHERE evidence_id = ?`, evidenceId);
      this.sql.exec(`UPDATE monid_knowledge SET statement = NULL, withdrawn = COALESCE(withdrawn, 'Source content erased.') WHERE evidence_id = ?`, evidenceId);
      return evidence.artifacts.flatMap((item) => item.digest === null ? [] : [item.digest]);
    });
    for (const digest of new Set(digests)) await this.ports.blobs.delete(blobKey(evidenceId, digest));
  }

  /** Reviewed and accepted uses of one route in one room, for choosing next time (M04). */
  outcomes(ownerId: string, roomId: string, routeId: string): { reviewed: number; accepted: number } {
    const reviews = this.rows('SELECT scope_json, review_json FROM monid_evidence WHERE review_json IS NOT NULL').filter((row) => {
      const scope = JSON.parse(row['scope_json'] as string) as MonidRetainedScope;
      return scope.ownerId === ownerId && scope.roomId === roomId && scope.routeId === routeId;
    }).map((row) => (JSON.parse(row['review_json'] as string) as { decision: MonidReviewDecision }).decision);
    return { reviewed: reviews.length, accepted: reviews.filter((item) => item === 'accepted').length };
  }
}

const blobKey = (evidenceId: string, digest: string) => `${evidenceId}/${digest}`;

/** Where a file came from, without the signed query that opens it. */
function originOf(url: string): string {
  try { const parsed = new URL(url); return `${parsed.protocol}//${parsed.host}`; } catch { return 'invalid'; }
}
