import { createHash } from "node:crypto";
import { openGame, yardFiles } from "./game-repo";
import { formatYardIndex, prepareGlbForYard } from "./glb";
import { fetchSharedCatalog, isAllowedSharedUrl, type SharedAsset } from "./shared-catalog";
import { publishSpawnWorld, uploadSpawnAsset } from "./spawn-api";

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

export async function syncCatalogToWorld(env: SyncConfig, opts: { dryRun?: boolean } = {}): Promise<SyncReport> {
  const dryRun = !!opts.dryRun;
  const maxPerRun = Math.max(1, Math.min(25, Number.parseInt(env.MAX_ASSETS_PER_RUN, 10) || 5));

  const catRes = await fetch(env.CATALOG_URL);
  if (!catRes.ok) throw new Error(`Catalog fetch failed: HTTP ${catRes.status}`);
  const catalog = (await catRes.json()) as { assets?: CatalogAsset[] };
  const assets = Array.isArray(catalog.assets) ? catalog.assets : [];

  const sharedSkipped: SyncReport["skipped"] = [];
  let sharedAssets: SharedAsset[] = [];
  let sharedDuplicates = 0;
  let sharedError: string | null = null;
  if (env.SHARED_CATALOG_URL) {
    try {
      const parsed = await fetchSharedCatalog(env.SHARED_CATALOG_URL);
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

  const game = await openGame(env);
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

  if (missing.length === 0 || dryRun) {
    return report;
  }

  if (!env.SPAWN_TOKEN) throw new Error("SPAWN_TOKEN secret is not configured");

  const files = new Map<string, string>();

  for (const asset of missing) {
    // Only imports count. A skipped asset stays missing, so counting it would let
    // the same unusable entries fill every run and hide the ones behind them.
    if (report.imported.length >= maxPerRun) break;
    const skip = (reason: string) =>
      report.skipped.push(
        asset.source === "shared"
          ? { id: asset.id, sha256: asset.sha256, reason, source: "shared" }
          : { id: asset.id, sha256: asset.sha256, reason },
      );
    let raw: Uint8Array;
    if (asset.source === "shared") {
      const fetched = await downloadShared(asset);
      if (typeof fetched === "string") {
        skip(fetched);
        continue;
      }
      raw = fetched;
    } else {
      const glbUrl = `${env.ASSET_BASE_URL.replace(/\/$/, "")}/${asset.sha256}.glb`;
      // A throw here would end the run before the assets already uploaded are committed.
      try {
        const res = await fetch(glbUrl);
        if (!res.ok) {
          skip(`download_http_${res.status}`);
          continue;
        }
        raw = new Uint8Array(await res.arrayBuffer());
      } catch {
        skip("download_failed");
        continue;
      }
    }
    const actualSha = createHash("sha256").update(raw).digest("hex");
    if (raw.byteLength !== asset.bytes || actualSha !== asset.sha256) {
      skip("integrity_mismatch");
      continue;
    }

    const prep = prepareGlbForYard(raw);
    if (!prep.ok) {
      skip(prep.reason);
      continue;
    }

    const safeId = asset.id.replace(/[^a-zA-Z0-9_]/g, "_");
    const uploadSha = createHash("sha256").update(prep.bytes).digest("hex");
    const cdnPath = await uploadSpawnAsset(
      env.SPAWN_ORIGIN,
      env.SPAWN_WORLD,
      env.SPAWN_TOKEN,
      `value.${uploadSha}.glb`,
      prep.bytes,
      uploadSha,
      "model/gltf-binary",
      `${safeId}.glb`,
    );

    const { path, text, entry } = yardFiles(safeId, cdnPath, prep, asset);
    files.set(path, text);
    yardIndex[asset.sha256] = entry;

    report.imported.push({ id: asset.id, sha256: asset.sha256, cdn: cdnPath, mats_patched: prep.matsPatched });
  }

  if (report.imported.length === 0) return report;

  files.set("yardIndex.js", formatYardIndex(yardIndex));
  const names = report.imported.map((i) => i.id).join(", ");
  report.commit_sha = await game.commit(files, `sync: import ${report.imported.length} Lattice asset(s) (${names})`);

  if (env.AUTO_PUBLISH === "true") {
    const pub = await publishSpawnWorld(env.SPAWN_ORIGIN, env.SPAWN_WORLD, env.SPAWN_TOKEN);
    report.published = pub.ok;
  }

  return report;
}

/** Download a shared-catalog binary; returns its bytes or a skip reason. */
async function downloadShared(asset: SharedAsset): Promise<Uint8Array | string> {
  let res: Response;
  try {
    res = await fetch(asset.url);
  } catch {
    return "download_failed";
  }
  // A redirect (github.com -> raw.githubusercontent.com) must land on an approved host too.
  if (res.url && !isAllowedSharedUrl(res.url)) return "shared_url_rejected";
  if (!res.ok) return `download_http_${res.status}`;
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > asset.bytes) return "integrity_mismatch";
  try {
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return "download_failed";
  }
}
