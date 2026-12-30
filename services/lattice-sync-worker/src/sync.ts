import { createHash } from "node:crypto";
import { openGame, yardFiles } from "./game-repo";
import { formatYardIndex, prepareGlbForYard, YARD_RULES } from "./glb";
import { isRedirect, MAX_REDIRECTS, RequestBudget } from "./requests";
import { fetchSharedCatalog, isAllowedSharedUrl, type SharedAsset } from "./shared-catalog";
import { publishSpawnWorld, uploadSpawnAsset } from "./spawn-api";
import { readSkips, SKIPS_FILE, skipsToWrite } from "./sync-skips";

export interface CatalogAsset {
  id: string;
  role: "part" | "shell" | "exterior";
  sha256: string;
  bytes: number;
  url?: string;
}

export interface SyncReport {
  ok: boolean;
  dry_run: boolean;
  catalog_count: number;
  indexed_count: number;
  missing_count: number;
  imported: Array<{ id: string; sha256: string; cdn: string; mats_patched: number }>;
  skipped: Array<{ id: string; sha256: string; reason: string; source?: "shared" }>;
  /** Valid entries read from SHARED_CATALOG_URL (0 when unset or unreadable). */
  shared_catalog_count: number;
  /** Shared entries dropped because the hosted catalog already lists their sha256. */
  shared_duplicate_count: number;
  /** Why the shared catalog could not be read, or null. The hosted sync still runs. */
  shared_catalog_error: string | null;
  published: boolean;
  commit_sha: string | null;
}

export interface SyncConfig {
  CATALOG_URL: string;
  ASSET_BASE_URL: string;
  SPAWN_ORIGIN: string;
  SPAWN_WORLD: string;
  SPAWN_GIT_URL: string;
  AUTO_PUBLISH: string;
  MAX_ASSETS_PER_RUN: string;
  /** Optional URL of `lattice/catalog/shared-assets.v1.json`. Unset means hosted catalog only. */
  SHARED_CATALOG_URL?: string;
  SPAWN_TOKEN?: string;
  SPAWN_GIT_AUTH?: string;
}

type Candidate = (CatalogAsset & { source: "hosted" }) | (SharedAsset & { source: "shared" });

/** Kept back while assets are handled, so that a run can always commit what it did and publish. */
const CLOSING_REQUESTS = 2;
/** The most one asset can cost: a download with every redirect, then an upload in three steps. */
const REQUESTS_PER_ASSET = 1 + MAX_REDIRECTS + 3;

export async function syncCatalogToWorld(env: SyncConfig, opts: { dryRun?: boolean } = {}): Promise<SyncReport> {
  const dryRun = !!opts.dryRun;
  const maxPerRun = Math.max(1, Math.min(25, Number.parseInt(env.MAX_ASSETS_PER_RUN, 10) || 5));

  const requests = new RequestBudget();

  const catRes = await requests.download(env.CATALOG_URL);
  if (!catRes.ok) throw new Error(`Catalog fetch failed: HTTP ${catRes.status}`);
  const catalog = (await catRes.json()) as { assets?: CatalogAsset[] };
  const assets = Array.isArray(catalog.assets) ? catalog.assets : [];

  const sharedSkipped: SyncReport["skipped"] = [];
  let sharedAssets: SharedAsset[] = [];
  let sharedDuplicates = 0;
  let sharedError: string | null = null;
  if (env.SHARED_CATALOG_URL) {
    try {
      const parsed = await fetchSharedCatalog(env.SHARED_CATALOG_URL, (url, init) => requests.download(url, init));
      sharedAssets = parsed.assets;
      for (const s of parsed.skipped) sharedSkipped.push({ ...s, source: "shared" });
    } catch (err) {
      sharedError = err instanceof Error ? err.message : "shared_catalog_failed";
    }
  }
  const hostedSha = new Set(assets.map((a) => a.sha256));
  const hostedIds = new Set(assets.map((a) => a.id.replace(/[^a-zA-Z0-9_]/g, "_")));
  const candidates: Candidate[] = assets.map((a) => ({ ...a, source: "hosted" as const }));
  for (const shared of sharedAssets) {
    if (hostedSha.has(shared.sha256)) {
      sharedDuplicates++;
      continue;
    }
    if (hostedIds.has(shared.id)) {
      // A different model under a hosted id would overwrite yard/<id>.js.
      sharedSkipped.push({ id: shared.id, sha256: shared.sha256, reason: "shared_id_conflict", source: "shared" });
      continue;
    }
    candidates.push({ ...shared, source: "shared" });
  }

  const game = await openGame(env, requests.send);
  const { yardIndex } = game;
  const missing = candidates.filter((a) => !Object.hasOwn(yardIndex, a.sha256));

  const report: SyncReport = {
    ok: true,
    dry_run: dryRun,
    catalog_count: assets.length,
    indexed_count: Object.keys(yardIndex).length,
    missing_count: missing.length,
    imported: [],
    skipped: [...sharedSkipped],
    shared_catalog_count: sharedAssets.length,
    shared_duplicate_count: sharedDuplicates,
    shared_catalog_error: sharedError,
    published: false,
    commit_sha: null,
  };

  const skips = readSkips(game, YARD_RULES);
  const known = (a: Candidate) => Object.hasOwn(skips.rejected, a.sha256);
  const skip = (asset: Candidate, reason: string) =>
    report.skipped.push(
      asset.source === "shared"
        ? { id: asset.id, sha256: asset.sha256, reason, source: "shared" }
        : { id: asset.id, sha256: asset.sha256, reason },
    );
  for (const asset of missing.filter(known)) skip(asset, skips.rejected[asset.sha256]!);

  if (dryRun) return report;

  const token = env.SPAWN_TOKEN ?? "";
  if (missing.length > 0 && !token) throw new Error("SPAWN_TOKEN secret is not configured");

  // New assets first, then the ones that failed before, longest ago first. Neither kind can hold up the other for good.
  const failedAt = new Map(skips.retry.map((sha, i) => [sha, i]));
  const queue = missing
    .filter((a) => !known(a))
    .sort((a, b) => (failedAt.get(a.sha256) ?? -1) - (failedAt.get(b.sha256) ?? -1));
  const files = new Map<string, string>();
  let uploadError: unknown;
  const settle = (asset: Candidate) => {
    skips.retry = skips.retry.filter((sha) => sha !== asset.sha256);
  };
  const retryLater = (asset: Candidate, reason: string) => {
    skip(asset, reason);
    settle(asset);
    skips.retry.push(asset.sha256);
  };

  for (const asset of queue) {
    // Only imports count here: a skipped asset must not take the place of a usable one.
    if (report.imported.length >= maxPerRun) break;
    if (requests.left < REQUESTS_PER_ASSET + CLOSING_REQUESTS) break;

    const raw = asset.source === "shared" ? await downloadShared(requests, asset) : await downloadHosted(requests, env.ASSET_BASE_URL, asset);
    if (typeof raw === "string") {
      retryLater(asset, raw);
      continue;
    }
    const actualSha = createHash("sha256").update(raw).digest("hex");
    if (raw.byteLength !== asset.bytes || actualSha !== asset.sha256) {
      retryLater(asset, "integrity_mismatch");
      continue;
    }

    const prep = prepareGlbForYard(raw);
    if (!prep.ok) {
      // These are the exact bytes the catalog names, so the answer can't change until YARD_RULES does.
      skip(asset, prep.reason);
      settle(asset);
      skips.rejected[asset.sha256] = prep.reason;
      continue;
    }

    const safeId = asset.id.replace(/[^a-zA-Z0-9_]/g, "_");
    const uploadSha = createHash("sha256").update(prep.bytes).digest("hex");
    let cdnPath: string;
    try {
      cdnPath = await uploadSpawnAsset(
        env.SPAWN_ORIGIN,
        env.SPAWN_WORLD,
        token,
        `value.${uploadSha}.glb`,
        prep.bytes,
        uploadSha,
        "model/gltf-binary",
        `${safeId}.glb`,
        requests.send,
      );
    } catch (err) {
      uploadError = err;
      retryLater(asset, "upload_failed");
      continue;
    }

    const { path, text, entry } = yardFiles(safeId, cdnPath, prep, asset);
    files.set(path, text);
    yardIndex[asset.sha256] = entry;
    settle(asset);

    report.imported.push({ id: asset.id, sha256: asset.sha256, cdn: cdnPath, mats_patched: prep.matsPatched });
  }

  // Forget assets that left the catalogs. When one of them couldn't be read, its assets only seem to have left.
  if (sharedError === null && Array.isArray(catalog.assets)) {
    const listed = new Set(missing.map((a) => a.sha256));
    skips.retry = skips.retry.filter((sha) => listed.has(sha));
    skips.rejected = Object.fromEntries(Object.entries(skips.rejected).filter(([sha]) => listed.has(sha)));
  }
  const skipsText = skipsToWrite(game, YARD_RULES, skips);
  if (skipsText !== null) files.set(SKIPS_FILE, skipsText);

  if (report.imported.length > 0) {
    files.set("yardIndex.js", formatYardIndex(yardIndex));
    const names = report.imported.map((i) => i.id).join(", ");
    report.commit_sha = await game.commit(files, `sync: import ${report.imported.length} Lattice asset(s) (${names})`);
  } else {
    if (files.size > 0) report.commit_sha = await game.commit(files, "sync: remember skipped Lattice assets");
    // Every upload failed, which is more likely a bad token or an outage than bad assets.
    if (uploadError !== undefined) throw uploadError;
    return report;
  }

  if (env.AUTO_PUBLISH === "true") {
    const pub = await publishSpawnWorld(env.SPAWN_ORIGIN, env.SPAWN_WORLD, token, requests.send);
    report.published = pub.ok;
  }

  return report;
}

/** Download a hosted binary; returns its bytes or a skip reason. */
async function downloadHosted(requests: RequestBudget, base: string, asset: CatalogAsset): Promise<Uint8Array | string> {
  try {
    const res = await requests.download(`${base.replace(/\/$/, "")}/${asset.sha256}.glb`);
    if (!res.ok) return `download_http_${res.status}`;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return "download_failed";
  }
}

/** Download a shared-catalog binary; returns its bytes or a skip reason. */
export async function downloadShared(requests: RequestBudget, asset: SharedAsset): Promise<Uint8Array | string> {
  let res: Response;
  try {
    res = await requests.download(asset.url, {}, isAllowedSharedUrl);
  } catch {
    return "download_failed";
  }
  // Each redirect (github.com -> raw.githubusercontent.com) must lead to an approved host too.
  if (isRedirect(res)) return "shared_url_rejected";
  if (!res.ok) return `download_http_${res.status}`;
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > asset.bytes) return "integrity_mismatch";
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return "download_failed";
  }
}
