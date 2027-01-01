/**
 * Parser for the public reusable asset catalog
 * (`lattice/catalog/shared-assets.v1.json`, schema
 * `spawn.lattice.shared-catalog.v1`).
 *
 * Entries are untrusted input: each one is validated on its own, and a bad
 * entry is reported as skipped instead of failing the whole sync. Only entries
 * that pass every check, and whose `url` points at an approved host, become
 * import candidates.
 */
import { MAX_GLB_BYTES } from "./glb";
import type { Send } from "./requests";

export const SHARED_CATALOG_SCHEMA = "spawn.lattice.shared-catalog.v1";
export const MAX_SHARED_CATALOG_BYTES = 1024 * 1024;
export const MAX_SHARED_ASSETS = 500;

const ASSET_ID = /^[a-z0-9_]{3,64}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ROLES = new Set(["part", "shell", "exterior"]);
const LICENSES = new Set(["CC0-1.0", "MIT", "Apache-2.0", "Original"]);

export interface SharedAsset {
  id: string;
  role: "part" | "shell" | "exterior";
  sha256: string;
  bytes: number;
  url: string;
}

export interface SharedSkip {
  id: string;
  sha256: string;
  reason: string;
}

export interface ParsedSharedCatalog {
  assets: SharedAsset[];
  skipped: SharedSkip[];
}

/**
 * Binary URLs must be https on a host the project already publishes from
 * (the same hosts `lattice/check.mjs` lets a proposal name), with no
 * credentials, port or query. GitHub URLs must stay under the Spawn-Backrooms
 * organisation.
 */
export function isAllowedSharedUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (host === "spawnbackrooms.com" || host === "www.spawn.co") return true;
  if (/%(?:2e|2f|5c)|\\/i.test(url.pathname)) return false;
  if (host === "github.com" || host === "raw.githubusercontent.com" || host === "media.githubusercontent.com") {
    return url.pathname.startsWith("/Spawn-Backrooms/");
  }
  return false;
}

function label(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 64) : "";
}

/** Validate one entry; returns the asset or the reason it was refused. */
function checkEntry(entry: unknown): SharedAsset | string {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "shared_invalid_entry";
  const a = entry as Record<string, unknown>;
  if (typeof a.id !== "string" || !ASSET_ID.test(a.id)) return "shared_invalid_id";
  if (typeof a.sha256 !== "string" || !SHA256_HEX.test(a.sha256)) return "shared_invalid_sha256";
  if (!Number.isInteger(a.bytes) || (a.bytes as number) <= 0 || (a.bytes as number) > MAX_GLB_BYTES) {
    return "shared_invalid_bytes";
  }
  if (typeof a.role !== "string" || !ROLES.has(a.role)) return "shared_invalid_role";
  if (a.use !== "shared_catalog") return "shared_invalid_use";
  if (a.room_id !== "shared") return "shared_invalid_room_id";
  if (typeof a.license !== "string" || !LICENSES.has(a.license)) return "shared_invalid_license";
  if (a.url === undefined || a.url === null || a.url === "") return "shared_url_missing";
  if (typeof a.url !== "string" || !isAllowedSharedUrl(a.url)) return "shared_url_rejected";
  return {
    id: a.id,
    role: a.role as SharedAsset["role"],
    sha256: a.sha256,
    bytes: a.bytes as number,
    url: a.url,
  };
}

/**
 * Parse the shared catalog document. Throws only when the document as a
 * whole is unusable (wrong schema or no assets array); individual bad
 * entries land in `skipped`.
 */
export function parseSharedCatalog(doc: unknown): ParsedSharedCatalog {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("shared catalog root must be a JSON object");
  }
  const root = doc as Record<string, unknown>;
  if (root.schema_version !== SHARED_CATALOG_SCHEMA) {
    throw new Error(`shared catalog schema_version must be "${SHARED_CATALOG_SCHEMA}"`);
  }
  if (!Array.isArray(root.assets)) throw new Error("shared catalog assets must be an array");
  if (root.assets.length > MAX_SHARED_ASSETS) {
    throw new Error(`shared catalog lists ${root.assets.length} assets (limit ${MAX_SHARED_ASSETS})`);
  }

  const assets: SharedAsset[] = [];
  const skipped: SharedSkip[] = [];
  const seenSha = new Set<string>();
  const seenId = new Set<string>();
  for (const entry of root.assets) {
    const result = checkEntry(entry);
    const raw = (entry ?? {}) as Record<string, unknown>;
    if (typeof result === "string") {
      skipped.push({ id: label(raw.id), sha256: label(raw.sha256), reason: result });
      continue;
    }
    if (seenSha.has(result.sha256) || seenId.has(result.id)) {
      skipped.push({ id: result.id, sha256: result.sha256, reason: "shared_duplicate_entry" });
      continue;
    }
    seenSha.add(result.sha256);
    seenId.add(result.id);
    assets.push(result);
  }
  return { assets, skipped };
}

/** Fetch and parse the shared catalog, bounding the response size. */
export async function fetchSharedCatalog(url: string, send: Send = fetch): Promise<ParsedSharedCatalog> {
  const res = await send(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`shared catalog fetch failed: HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_SHARED_CATALOG_BYTES) throw new Error("shared catalog exceeds 1 MiB");
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_SHARED_CATALOG_BYTES) throw new Error("shared catalog exceeds 1 MiB");
  let doc: unknown;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buf));
  } catch {
    throw new Error("shared catalog is not valid UTF-8 JSON");
  }
  return parseSharedCatalog(doc);
}
