export type Phase = 'home' | 'consent' | 'preparing' | 'prepared' | 'active' | 'returning' | 'returned' | 'aborted';
export type GuestData = Record<string, unknown>;
export type GuestSnapshot = { phase: Phase; data: GuestData } & (
  | { writable: true; writeEpoch: string }
  | { writable: false; writeEpoch: null }
);
export interface StoreRow {
  version: string;
  /** Missing on legacy rows until the next local read or transition. */
  writeEpoch?: string | null;
  deleteAfter: number | null;
  /** The last launch this guest accepted. A public value, not a credential. */
  spent?: string;
  phase: Phase;
  guest: GuestData;
  [key: string]: unknown;
}
export interface Store {
  read(key: string): Promise<StoreRow | null>;
  pending?(after: string, end: string, limit: number): Promise<string[]>;
  compareAndSet(key: string, expected: string | null, next: StoreRow): Promise<boolean>;
}

export interface PortalOptions {
  spawnOrigin: string;
  allowLocalhost?: boolean;
}
export interface PartnerOptions extends PortalOptions {
  world: string;
  origin: string;
  label: string;
  secret: string;
  store?: Store;
  fetch?(url: string, init: RequestInit): Promise<Response>;
}
export interface PortalLinks {
  readonly preview: string;
  readonly publicRoom: string;
}
export interface RegisteredLinks extends PortalLinks { readonly start: string }

export function previewLink(options: PortalOptions): string;
export function portalLinks(options: PortalOptions & { world: string }): RegisteredLinks;
export function portalLinks(options: PortalOptions): PortalLinks;

export interface Partner {
  links: RegisteredLinks;
  reconcilePending(options?: { cursor?: string | null; limit?: number }): Promise<{
    cursor: string | null; scanned: number; skipped: number; pending: number; released: number; unresolved: number;
  }>;
  fetch(request: Request): Promise<Response>;
  withGuest(request: Request, page: Response): Promise<Response>;
  readGuest(request: Request): Promise<GuestSnapshot | null>;
  /** Pass the epoch of the snapshot that generated this input. */
  updateGuest(request: Request, expectedEpoch: string, transform: (data: GuestData) => GuestData): Promise<boolean>;
}
export function createPartner(options: PartnerOptions): Partner;
export function createMemoryStore(max?: number): Store;
export const sessionSchema: string;
interface SQLite {
  exec(sql: string): void;
  prepare(sql: string): {
    get(key: string): Record<string, unknown> | undefined;
    all(...args: (string | number)[]): Record<string, unknown>[];
    run(...args: (string | number | null)[]): { changes: number | bigint };
  };
}
interface D1 {
  withSession(consistency: 'first-primary'): {
    prepare(sql: string): { bind(...args: (string | number)[]): {
      first(column: string): Promise<unknown>;
      all(): Promise<{ results: unknown[] }>;
    } };
  };
  prepare(sql: string): { bind(...args: (string | number | null)[]): {
    run(): Promise<{ meta: { changes: number } }>;
  } };
}
export function createSqliteStore(database: SQLite): Store & { purgeExpired(): number };
export function createD1Store(database: D1): Store & { purgeExpired(): Promise<number> };
