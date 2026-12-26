import * as v from 'valibot';
import { deriveMonidTenant, type MonidCredentialLease, type MonidCredentialPort, type MonidCredentialPurpose, type MonidPrincipal, type MonidRetainedScope } from './monid-admission.ts';
import type { MonidSql } from './monid-budget-ledger.ts';
import { canonicalJson, type MonidTransport, sha256Digest } from './monid-http-adapter.ts';
import type { MonidOperations } from './monid-operations.ts';
import type { MonidSettlementDesk } from './monid-settlement.ts';

/**
 * An owner's own Monid workspace, connected with OAuth and used only for the rooms
 * they choose (Monid program M29, Spawn issue #1150). Optional: platform-managed
 * tools do not need it.
 *
 * Connecting proves who the account belongs to and nothing more. It enables no room,
 * effect or spending: each room is added by hand, and each run still needs the
 * room's own permission, budget and approval. Tokens go straight from the provider
 * to the host's store. This code holds a name for them, never the tokens.
 *
 * From https://monid.ai/docs/integrations/oauth, read on 2026-12-22.
 */
export const MONID_OAUTH_RESOURCE = 'https://api.monid.ai/v1' as const;
export const MONID_WORKSPACE_HEADER = 'x-workspace-id' as const;
/** Never a name or an email address: nothing here needs them. */
export const MONID_OAUTH_SCOPES = ['openid', 'offline_access', 'user:org:read'] as const;
const STATE_LASTS_MS = 600_000, REFRESH_EARLY_MS = 60_000, CHECK_EVERY_MS = 300_000, LONGEST_RETRY_MS = 3_600_000;
const NEW_WORK: readonly MonidCredentialPurpose[] = ['discover', 'inspect', 'run'], FOLLOW_UP: readonly MonidCredentialPurpose[] = ['read-run', 'stop'];

export class MonidOwnerAccountError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'MonidOwnerAccountError'; this.code = code; }
}
const refuse = (code: string): never => { throw new MonidOwnerAccountError(code); };
const ref = v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/));
const text = v.pipe(v.string(), v.minLength(1), v.maxLength(500));

/** What the host's token exchange tells us. It has already put the tokens away under `credentialRef`. */
const grantSchema = v.strictObject({ credentialRef: ref, subject: text, scopes: v.pipe(v.array(text), v.maxLength(50)), expiresAtMs: v.pipe(v.number(), v.safeInteger()), canRefresh: v.boolean() });
export type OwnerGrant = v.InferOutput<typeof grantSchema>;
const workspacesSchema = v.pipe(v.array(v.strictObject({ workspaceId: ref, slug: v.nullable(text) })), v.maxLength(1000));

export interface MonidOwnerAccountPorts {
  /** From Monid's reviewed client setup and its discovery document. */
  client: { clientId: string; redirectUri: string; authorizationEndpoint: string };
  /** Exchange the code, verify the identity token and store the tokens, all on the server. */
  exchange(input: { code: string; verifier: string; redirectUri: string; resource: string }): Promise<unknown>;
  /** Use the stored refresh token. `revoked` only when Monid says so; anything unclear must throw. */
  refresh(credentialRef: string): Promise<unknown | 'revoked'>;
  /** `GET /v1/auth/workspaces` with this credential. */
  workspaces(credentialRef: string): Promise<unknown>;
  /** Delete the stored tokens, and tell Monid when it can be told. Asked again until it succeeds, so an absent one is a success. */
  forget(credentialRef: string): Promise<void>;
  /** Send with `Authorization` added from the store. */
  send(credentialRef: string): MonidTransport;
  mayConnect(principal: MonidPrincipal): boolean;
  /** Whether this person owns this room now. */
  ownsRoom(principal: MonidPrincipal, roomId: string): boolean;
  operations: Pick<MonidOperations, 'dependsOn'>;
  /** At least 32 random bytes, base64url. */
  random(): string;
}
export type OwnerAccountState = 'choose-workspace' | 'connected' | 'reconnect-needed' | 'disconnecting' | 'disconnected';
export interface OwnerAccountView {
  accountRef: string; state: OwnerAccountState; workspace: { id: string; slug: string | null } | null; rooms: string[];
  /** Said in full, because Monid has no smaller OAuth permission. */
  granted: { scopes: string[]; unattended: boolean };
}
interface Account { ref: string; ownerId: string; subject: string; state: OwnerAccountState; workspace: { id: string; slug: string | null } | null; credentialRef: string | null; scopes: string[]; expiresAtMs: number; canRefresh: boolean;
  /** While disconnecting: when to look again whether the paid runs are finished. */ checkAtMs?: number }

export class MonidOwnerAccounts implements MonidCredentialPort {
  private readonly sql: MonidSql;
  private readonly ports: MonidOwnerAccountPorts;
  private readonly now: () => number;
  private readonly refreshing = new Map<string, Promise<void>>();
  constructor(sql: MonidSql, ports: MonidOwnerAccountPorts, options: { now?: () => number } = {}) {
    this.sql = sql;
    this.ports = ports;
    this.now = options.now ?? Date.now;
    const at = new URL(ports.client.authorizationEndpoint);
    if (at.protocol !== 'https:' || !/(^|\.)monid\.ai$/.test(at.hostname)) refuse('MONID_OWNER_CLIENT_INVALID');
    sql.exec('CREATE TABLE IF NOT EXISTS monid_owner_logins (state_digest TEXT PRIMARY KEY, owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, installation_id TEXT NOT NULL, verifier TEXT NOT NULL, account_ref TEXT, until_ms INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS monid_owner_accounts (account_ref TEXT PRIMARY KEY, owner_id TEXT NOT NULL, body TEXT NOT NULL)');
    // A removed room keeps its row: its earlier runs are still this account's.
    sql.exec('CREATE TABLE IF NOT EXISTS monid_owner_rooms (account_ref TEXT NOT NULL, room_id TEXT NOT NULL, tenant_ref TEXT NOT NULL, on_now INTEGER NOT NULL, PRIMARY KEY (account_ref, room_id))');
    // Tokens nobody uses any more. A row goes only once the host has said that its token is deleted.
    sql.exec('CREATE TABLE IF NOT EXISTS monid_owner_deletions (credential_ref TEXT PRIMARY KEY, tries INTEGER NOT NULL, next_ms INTEGER NOT NULL)');
  }
  private rows(query: string, ...values: Array<string | number | null>) { return Array.from(this.sql.exec(query, ...values)); }
  private find(accountRef: string): Account | undefined { const [row] = this.rows('SELECT body FROM monid_owner_accounts WHERE account_ref = ?', accountRef); return row === undefined ? undefined : JSON.parse(row['body'] as string) as Account; }
  private save(account: Account): void { this.sql.exec('INSERT INTO monid_owner_accounts VALUES (?, ?, ?) ON CONFLICT (account_ref) DO UPDATE SET body = excluded.body', account.ref, account.ownerId, JSON.stringify(account)); }
  private using(credentialRef: string): boolean { return this.rows(`SELECT 1 FROM monid_owner_accounts WHERE json_extract(body, '$.credentialRef') = ? LIMIT 1`, credentialRef).length > 0; }
  /** Write down that a token must go, in the same transaction that stops using it. A crash or a failed deletion then loses nothing. */
  private retire(credentialRef: string | null): void {
    if (credentialRef !== null) this.sql.exec('INSERT INTO monid_owner_deletions VALUES (?, 0, ?) ON CONFLICT (credential_ref) DO NOTHING', credentialRef, this.now());
  }
  /** Try the deletions that are due, or this one now. */
  private async erase(only?: string | null): Promise<void> {
    if (only === null) return;
    const due = only === undefined ? this.rows('SELECT * FROM monid_owner_deletions WHERE next_ms <= ? ORDER BY next_ms LIMIT 100', this.now()) : this.rows('SELECT * FROM monid_owner_deletions WHERE credential_ref = ?', only);
    for (const row of due) {
      const credentialRef = row['credential_ref'] as string, tries = (row['tries'] as number) + 1;
      // The host may have given the same name to a newer token.
      const gone = this.using(credentialRef) || await this.ports.forget(credentialRef).then(() => true, () => false);
      if (gone) this.sql.exec('DELETE FROM monid_owner_deletions WHERE credential_ref = ?', credentialRef);
      else this.sql.exec('UPDATE monid_owner_deletions SET tries = ?, next_ms = ? WHERE credential_ref = ?', tries, this.now() + Math.min(60_000 * 2 ** Math.min(tries - 1, 10), LONGEST_RETRY_MS), credentialRef);
    }
  }
  /** Someone else's account reads as no account. */
  private own(principal: MonidPrincipal, accountRef: string): Account {
    const account = this.find(accountRef);
    return account === undefined || account.ownerId !== principal.ownerId || this.ports.mayConnect(principal) !== true ? refuse('MONID_OWNER_ACCOUNT_UNKNOWN') : account;
  }

  // -- connecting -----------------------------------------------------------------

  /** The address to send the owner to. Pass `reconnect` to renew an account they already have. */
  async begin(principal: MonidPrincipal, options: { reconnect?: string } = {}): Promise<{ url: string }> {
    if (this.ports.mayConnect(principal) !== true) return refuse('MONID_OWNER_CONNECT_DENIED');
    if (options.reconnect !== undefined && !['connected', 'reconnect-needed'].includes(this.own(principal, options.reconnect).state)) return refuse('MONID_OWNER_ACCOUNT_CLOSED');
    const state = this.ports.random(), verifier = this.ports.random();
    if (![state, verifier].every((value) => /^[A-Za-z0-9_-]{43,128}$/.test(value)) || state === verifier) return refuse('MONID_OWNER_RANDOM_INVALID');
    const challenge = btoa(String.fromCharCode(...sha256Digest(verifier).slice(7).match(/../g)!.map((byte) => Number.parseInt(byte, 16)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    this.sql.exec('DELETE FROM monid_owner_logins WHERE until_ms <= ?', this.now());
    // A sign-in that never got as far as a workspace leaves no token behind.
    for (const row of this.rows('SELECT body FROM monid_owner_accounts WHERE owner_id = ?', principal.ownerId)) {
      const left = JSON.parse(row['body'] as string) as Account;
      if (left.state !== 'choose-workspace') continue;
      this.sql.transaction(() => { this.sql.exec('DELETE FROM monid_owner_accounts WHERE account_ref = ?', left.ref); this.retire(left.credentialRef); });
      await this.erase(left.credentialRef);
    }
    this.sql.exec('INSERT INTO monid_owner_logins VALUES (?, ?, ?, ?, ?, ?, ?)', sha256Digest(state), principal.ownerId, principal.actorId, principal.installationId, verifier, options.reconnect ?? null, this.now() + STATE_LASTS_MS);
    const url = new URL(this.ports.client.authorizationEndpoint);
    for (const [key, value] of Object.entries({ response_type: 'code', client_id: this.ports.client.clientId, redirect_uri: this.ports.client.redirectUri, scope: MONID_OAUTH_SCOPES.join(' '), resource: MONID_OAUTH_RESOURCE, state, code_challenge: challenge, code_challenge_method: 'S256' })) url.searchParams.set(key, value);
    return { url: url.toString() };
  }

  /** The provider sent the owner back. Works once, for the person who began. */
  async finish(principal: MonidPrincipal, answer: { state: string; code: string }): Promise<{ accountRef: string; workspaces: Array<{ workspaceId: string; slug: string | null }> }> {
    const login = this.sql.transaction(() => {
      const key = sha256Digest(answer.state), [row] = this.rows('SELECT * FROM monid_owner_logins WHERE state_digest = ?', key);
      // Used up whoever brings it, so that a stolen link is worth one failed try.
      this.sql.exec('DELETE FROM monid_owner_logins WHERE state_digest = ?', key);
      return row;
    });
    if (login === undefined || login['owner_id'] !== principal.ownerId || login['actor_id'] !== principal.actorId || login['installation_id'] !== principal.installationId || this.now() >= (login['until_ms'] as number) || this.ports.mayConnect(principal) !== true) return refuse('MONID_OWNER_LOGIN_INVALID');
    const raw = await this.ports.exchange({ code: answer.code, verifier: login['verifier'] as string, redirectUri: this.ports.client.redirectUri, resource: MONID_OAUTH_RESOURCE }).catch(() => refuse('MONID_OWNER_EXCHANGE_FAILED'));
    const parsed = v.safeParse(grantSchema, raw);
    if (!parsed.success) return refuse('MONID_OWNER_EXCHANGE_INVALID');
    const grant = parsed.output;
    try {
      if (wider(grant.scopes)) return refuse('MONID_OWNER_SCOPE_WIDER');
      const listed = v.safeParse(workspacesSchema, await this.ports.workspaces(grant.credentialRef).catch(() => null));
      if (!listed.success) return refuse('MONID_OWNER_WORKSPACES_UNREADABLE');
      if (listed.output.length === 0) return refuse('MONID_OWNER_NO_WORKSPACE');
      const again = login['account_ref'] as string | null;
      let old: string | null = null;
      const accountRef = this.sql.transaction(() => {
        const token = { credentialRef: grant.credentialRef, scopes: grant.scopes, expiresAtMs: grant.expiresAtMs, canRefresh: grant.canRefresh };
        if (again === null) {
          const account: Account = { ref: `owner-login-${sha256Digest(canonicalJson([principal.ownerId, answer.state])).slice(7, 39)}`, ownerId: principal.ownerId, subject: grant.subject, state: 'choose-workspace', workspace: null, ...token };
          this.save(account);
          return account.ref;
        }
        const account = this.own(principal, again);
        if (!['connected', 'reconnect-needed'].includes(account.state)) return refuse('MONID_OWNER_ACCOUNT_CLOSED');
        // Runs already paid for belong to this person and workspace. Another one cannot take them over.
        if (account.subject !== grant.subject || !listed.output.some((item) => item.workspaceId === account.workspace!.id)) return refuse('MONID_OWNER_WRONG_ACCOUNT');
        old = account.credentialRef;
        this.save({ ...account, ...token, state: 'connected' });
        this.retire(old);
        return account.ref;
      });
      await this.erase(old);
      return { accountRef, workspaces: again === null ? listed.output : [] };
    } catch (error) {
      this.retire(grant.credentialRef);
      await this.erase(grant.credentialRef);
      throw error;
    }
  }

  /** The owner names the workspace. It is fixed from then on: another workspace is another account. */
  async choose(principal: MonidPrincipal, loginRef: string, workspaceId: string): Promise<OwnerAccountView> {
    const login = this.own(principal, loginRef);
    if (login.state !== 'choose-workspace' || login.credentialRef === null) return refuse('MONID_OWNER_ACCOUNT_CLOSED');
    const listed = v.safeParse(workspacesSchema, await this.ports.workspaces(login.credentialRef).catch(() => null));
    const workspace = listed.success ? listed.output.find((item) => item.workspaceId === workspaceId) : undefined;
    if (workspace === undefined) return refuse('MONID_OWNER_WORKSPACE_UNKNOWN');
    const accountRef = `owner-acct-${sha256Digest(canonicalJson(['spawn.monid-owner-account.v1', principal.ownerId, login.subject, workspaceId])).slice(7, 47)}`;
    return this.sql.transaction(() => {
      // Read again: another window may have chosen, disconnected or signed in anew while Monid answered.
      const current = this.own(principal, loginRef);
      if (current.state !== 'choose-workspace' || current.credentialRef !== login.credentialRef) return refuse('MONID_OWNER_ACCOUNT_CLOSED');
      const before = this.find(accountRef);
      if (before !== undefined && before.state !== 'disconnected') return refuse('MONID_OWNER_ALREADY_CONNECTED');
      this.sql.exec('DELETE FROM monid_owner_accounts WHERE account_ref = ?', loginRef);
      this.save({ ...current, ref: accountRef, state: 'connected', workspace: { id: workspace.workspaceId, slug: workspace.slug } });
      // Coming back after a disconnect brings back no room.
      this.sql.exec('UPDATE monid_owner_rooms SET on_now = 0 WHERE account_ref = ?', accountRef);
      return this.view(principal, accountRef);
    });
  }

  view(principal: MonidPrincipal, accountRef: string): OwnerAccountView {
    const { state, workspace, scopes, canRefresh } = this.own(principal, accountRef);
    return { accountRef, state, workspace, granted: { scopes: [...scopes], unattended: canRefresh }, rooms: this.rows('SELECT room_id FROM monid_owner_rooms WHERE account_ref = ? AND on_now = 1 ORDER BY room_id', accountRef).map((row) => row['room_id'] as string) };
  }

  // -- which rooms may use it --------------------------------------------------------

  setRoom(principal: MonidPrincipal, accountRef: string, roomId: string, on: boolean): void {
    this.sql.transaction(() => {
      const account = this.own(principal, accountRef);
      if (on && account.state !== 'connected') return refuse('MONID_OWNER_ACCOUNT_CLOSED');
      if (on && this.ports.ownsRoom(principal, v.parse(ref, roomId)) !== true) return refuse('MONID_OWNER_ROOM_DENIED');
      if (!on) { this.sql.exec('UPDATE monid_owner_rooms SET on_now = 0 WHERE account_ref = ? AND room_id = ?', accountRef, roomId); return; }
      this.sql.exec('INSERT INTO monid_owner_rooms VALUES (?, ?, ?, 1) ON CONFLICT (account_ref, room_id) DO UPDATE SET on_now = 1', accountRef, roomId, deriveMonidTenant({ ownerId: account.ownerId, accountRef, roomId }));
    });
  }
  /** For the host's room authority: may a new run in this room use this account? Also asked inside the claim. */
  allows(scope: Pick<MonidRetainedScope, 'ownerId' | 'accountRef' | 'roomId'>): boolean {
    const account = this.find(scope.accountRef);
    return account !== undefined && account.state === 'connected' && account.ownerId === scope.ownerId && this.rows('SELECT 1 FROM monid_owner_rooms WHERE account_ref = ? AND room_id = ? AND on_now = 1', scope.accountRef, scope.roomId).length === 1;
  }
  /** The host calls this when a room gets another owner. The old owner's account stops paying for it at once. */
  roomChangedOwner(roomId: string): void { this.sql.exec('UPDATE monid_owner_rooms SET on_now = 0 WHERE room_id = ?', roomId); }

  // -- using it ----------------------------------------------------------------------

  /** `MonidAdmissionPorts.credentials` for owner accounts. New work needs a room that is on. Following a paid run does not. */
  async open(request: Parameters<MonidCredentialPort['open']>[0]): Promise<MonidCredentialLease> {
    await this.fresh(request.accountRef);
    const account = this.find(request.accountRef);
    if (account === undefined || account.workspace === null || account.workspace.id !== request.workspaceRef) return refuse('MONID_OWNER_ACCOUNT_UNKNOWN');
    const [room] = this.rows('SELECT on_now FROM monid_owner_rooms WHERE account_ref = ? AND tenant_ref = ?', request.accountRef, request.tenantRef);
    if (room === undefined) return refuse('MONID_OWNER_ROOM_DENIED');
    const purposes = account.state === 'connected' && room['on_now'] === 1 ? [...NEW_WORK, ...FOLLOW_UP] : account.state === 'connected' || account.state === 'disconnecting' ? [...FOLLOW_UP] : [];
    if (!purposes.includes(request.purpose) || account.credentialRef === null) return refuse(account.state === 'connected' ? 'MONID_OWNER_ROOM_DENIED' : 'MONID_OWNER_RECONNECT_NEEDED');
    const workspaceId = account.workspace.id;
    // Looked up when it is used: a renewal in between has deleted the token that was current here.
    const send: MonidTransport = async (outgoing) => {
      const credentialRef = this.find(request.accountRef)?.credentialRef ?? null;
      return credentialRef === null ? refuse('MONID_OWNER_RECONNECT_NEEDED') : this.ports.send(credentialRef)(outgoing);
    };
    return {
      // Rooms name the account, not the token behind it, so renewing a token changes no approval.
      credentialRef: request.credentialRef, workspaceRef: workspaceId, accountRef: account.ref, tenantRef: null, purposes,
      auditRef: `owner-use-${sha256Digest(canonicalJson([account.ref, request.tenantRef, request.purpose, this.now()])).slice(7, 39)}`,
      transport: (outgoing) => send({ ...outgoing, headers: { ...outgoing.headers, [MONID_WORKSPACE_HEADER]: workspaceId } }),
    };
  }

  /** Renew a token that is about to end. Everyone waiting shares one renewal: a refresh token may work only once. */
  private fresh(accountRef: string): Promise<void> {
    const account = this.find(accountRef);
    if (account === undefined || account.credentialRef === null || !['connected', 'disconnecting'].includes(account.state) || this.now() < account.expiresAtMs - REFRESH_EARLY_MS) return Promise.resolve();
    const running = this.refreshing.get(accountRef);
    if (running !== undefined) return running;
    const used = account.credentialRef;
    const renew = (async () => {
      const raw = account.canRefresh ? await this.ports.refresh(used).catch(() => refuse('MONID_OWNER_REFRESH_FAILED')) : 'revoked';
      const parsed = raw === 'revoked' ? null : v.safeParse(grantSchema, raw);
      if (parsed !== null && !parsed.success) return refuse('MONID_OWNER_REFRESH_FAILED');
      const grant = parsed?.output, good = grant !== undefined && grant.subject === account.subject && !wider(grant.scopes);
      this.sql.transaction(() => {
        const current = this.find(accountRef);
        const open = current !== undefined && current.credentialRef === used && ['connected', 'disconnecting'].includes(current.state);
        // Reconnected or disconnected meanwhile: that decision stands.
        if (open) this.save(good ? { ...current, credentialRef: grant.credentialRef, scopes: grant.scopes, expiresAtMs: grant.expiresAtMs, canRefresh: grant.canRefresh } : { ...current, state: 'reconnect-needed', credentialRef: null });
        // Whichever of the two the account does not hold now is of no more use.
        this.retire(used);
        if (grant !== undefined) this.retire(grant.credentialRef);
      });
      await this.erase(used);
      if (grant !== undefined) await this.erase(grant.credentialRef);
    })().finally(() => { this.refreshing.delete(accountRef); });
    this.refreshing.set(accountRef, renew);
    return renew;
  }

  // -- leaving -------------------------------------------------------------------------

  /**
   * Stop new runs at once. The tokens stay until every paid run is finished, because
   * only they can read those runs. `now` deletes them anyway and returns what is then
   * left open: it keeps its money held until the owner reconnects. `tokenDeleted` is
   * false while a token still exists, also when its deletion failed: `tick` tries again.
   */
  async disconnect(principal: MonidPrincipal, accountRef: string, how: 'when-finished' | 'now'): Promise<{ state: OwnerAccountState; stillOpen: string[]; tokenDeleted: boolean }> {
    const account = this.own(principal, accountRef);
    const stillOpen = this.ports.operations.dependsOn({ accountRef }).map((item) => item.originalId), wait = how === 'when-finished' && stillOpen.length > 0 && account.credentialRef !== null;
    // With runs left open, only this same account can ever read them, so it stays reconnectable.
    const state: OwnerAccountState = wait ? 'disconnecting' : stillOpen.length > 0 ? 'reconnect-needed' : 'disconnected';
    this.sql.transaction(() => {
      this.save({ ...account, state, ...(wait ? { checkAtMs: this.now() + CHECK_EVERY_MS } : { credentialRef: null }) });
      this.sql.exec('UPDATE monid_owner_rooms SET on_now = 0 WHERE account_ref = ?', accountRef);
      if (!wait) this.retire(account.credentialRef);
    });
    if (wait) return { state, stillOpen, tokenDeleted: false };
    await this.erase(account.credentialRef);
    return { state, stillOpen, tokenDeleted: account.credentialRef === null || this.rows('SELECT 1 FROM monid_owner_deletions WHERE credential_ref = ?', account.credentialRef).length === 0 };
  }

  /** For the host's alarm: close accounts whose paid runs are finished, and try again to delete tokens. */
  async tick(): Promise<void> {
    for (const row of this.rows(`SELECT body FROM monid_owner_accounts WHERE json_extract(body, '$.state') = 'disconnecting'`)) {
      const account = JSON.parse(row['body'] as string) as Account;
      if (this.now() < (account.checkAtMs ?? 0)) continue;
      this.sql.transaction(() => {
        const done = this.ports.operations.dependsOn({ accountRef: account.ref }).length === 0;
        this.save({ ...account, ...(done ? { state: 'disconnected', credentialRef: null } : { checkAtMs: this.now() + CHECK_EVERY_MS }) });
        if (done) this.retire(account.credentialRef);
      });
    }
    await this.erase();
  }
  /** When `tick` next has something to do. Null when nothing is left. */
  nextWakeMs(): number | null {
    const [row] = this.rows(`SELECT MIN(at) AS at FROM (SELECT next_ms AS at FROM monid_owner_deletions UNION ALL SELECT COALESCE(json_extract(body, '$.checkAtMs'), 0) FROM monid_owner_accounts WHERE json_extract(body, '$.state') = 'disconnecting')`);
    return row!['at'] as number | null;
  }
}

/** More than was asked for is refused, not quietly kept. */
function wider(scopes: readonly string[]): boolean { return scopes.some((scope) => !(MONID_OAUTH_SCOPES as readonly string[]).includes(scope)); }

export interface PayerCosts { runs: number; chargedMinor: string; heldMinor: string; unsettled: number }
/** Who pays for what in one room. The two are never added together. */
export function costsByPayer(sql: MonidSql, settlement: Pick<MonidSettlementDesk, 'liability'>, room: { ownerId: string; roomId: string }): { owner: PayerCosts; platform: PayerCosts } {
  const sums = { owner: { runs: 0, charged: 0n, held: 0n, unsettled: 0 }, platform: { runs: 0, charged: 0n, held: 0n, unsettled: 0 } };
  for (const row of sql.exec(`SELECT original_id, scope_json FROM monid_originals WHERE owner_id = ? AND room_id = ? AND state <> 'rejected'`, room.ownerId, room.roomId)) {
    const sum = sums[(JSON.parse(row['scope_json'] as string) as MonidRetainedScope).accountRef.startsWith('owner-acct-') ? 'owner' : 'platform'], bill = settlement.liability(row['original_id'] as string);
    sum.runs++; sum.charged += BigInt(bill.netMinor ?? '0'); sum.held += BigInt(bill.heldMinor); if (bill.unsettled !== null) sum.unsettled++;
  }
  const show = (sum: typeof sums.owner): PayerCosts => ({ runs: sum.runs, chargedMinor: sum.charged.toString(), heldMinor: sum.held.toString(), unsettled: sum.unsettled });
  return { owner: show(sums.owner), platform: show(sums.platform) };
}
