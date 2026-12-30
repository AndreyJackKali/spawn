# Lattice Sync Worker

Two jobs, both for Lattice's development files and neither on a schedule: `POST /push` puts approved builds in, and the older `POST /sync` imports models from the hosted catalog.

## Push approved builds

`POST /push` reads [`lattice/catalog/approved-builds.v1.json`](../../lattice/catalog/approved-builds.v1.json) and each build's folder from this repository's `main`, checks everything again, and writes them to the game in one commit. It never publishes: a person does that on Spawn.

| Call (`Authorization: Bearer <SYNC_SECRET>`) | What it does |
| --- | --- |
| `POST /push` | Dry run: what would be added or updated, which files change, and what is refused and why |
| `POST /push?build=<id>` | The same for one build |
| `POST /push?apply=1` | Writes it. Needs the variable `PUSH_ENABLED` set to `"true"`; it is unset by default |
| `POST /undo?build=<id>` | Dry run of putting back what the game had before that build's last push |
| `POST /undo?build=<id>&apply=1` | Writes the undo as a new commit. An undone approval stays out until it is asked for by name |

- **Files it writes:** `communityBuilds.js` (what the game draws), `communityBuildsLog.json` (what was pushed, when, and what an undo restores), and for new models `yardIndex.js` and `yard/<id>_<hash>.js`. Lattice's builder agreed these names and places. The game draws its own files; the log is only a record.
- **Files already started:** text before the builds and builds that aren't ours stay. If either file holds anything the push can't read whole, it writes nothing.
- **At most 32 rooms**, counting the game's own Switchyard. Model packs don't count.
- **Keep it off at first:** Lattice's builder wants to check one complete import before `PUSH_ENABLED` is set.
- **Other people's edits:** it starts from the newest version and carries every other file over as it is. If someone pushes at the same moment, Spawn refuses ours and nothing changes. If someone edited or removed a build inside the game, that build is left alone and reported.
- **Not undone:** model files stay on Spawn after an undo. Nothing uses them.
- **Untested:** it has run against a local git server, not yet against Spawn.

## Sync the hosted catalog

A zero-dependency Cloudflare Worker that automatically syncs newly approved GLB assets from the SPAWN Bridge catalog (`spawnbackrooms.com/api/v1/spawn-bridge/assets/catalog.json`) into the live `@backroom/lattice` world on Spawn.co—without waiting on a manual developer pull.

### How it works

1. Runs on demand via `POST /sync` (Bearer-authenticated with `SYNC_SECRET`; supports `?dry_run=1`).
2. Fetches `catalog.json` and reads the current `yardIndex.js` directly from `git.spawn.co/@backroom/lattice.git` over Git Smart-HTTP (`depth 1`).
3. For each unindexed SHA-256 hash, until `MAX_ASSETS_PER_RUN` assets are imported (a skipped asset does not count) or the run is close to the 50 requests of Cloudflare's free plan. `src/requests.ts` counts every request that goes out, redirects included, and the last two are kept for the commit and the publish. A download may follow two redirects; Git, uploads and the publish follow none:
   - Downloads and verifies exact `bytes`, `SHA-256`, and `glTF` v2 binary magic.
   - Rejects external URIs, Draco/meshopt compression, and `EXT_texture_webp` (returns structured skip reason `webp_requires_png_or_jpeg` because Spawn 7 prefers PNG/JPEG textures and Workers have no native WebP decoder).
   - Automatically promotes `emissiveTexture` → `pbrMetallicRoughness.baseColorTexture` (`baseColorFactor: [1, 1, 1, 1]`) on any material missing a base color texture so glowing screens never render black.
   - Computes bottom-center pivot `(x, y, z, h)`, bounds, and `yardGlow` WGSL shader material arrays.
   - Uploads to Spawn CDN via `POST /api/sdk/v1/{world}/assets/upload-target` or `PUT /api/sdk/v1/{world}/assets/{name}`.
   - Remembers what it skipped in `latticeSyncSkips.json`, beside `yardIndex.js` in the game. Bytes the converter refuses are not downloaded again until `YARD_RULES` in `src/glb.ts` is raised. A failed download, hash check or upload is tried again, after everything new. The file changes only when what it holds changes, so a run without imports can add one commit.
4. When `SHARED_CATALOG_URL` is set, also reads the public reusable catalog (`lattice/catalog/shared-assets.v1.json`, schema `spawn.lattice.shared-catalog.v1`) and merges its approved entries after the hosted ones:
   - Each entry is validated on its own (`id`, `sha256`, `bytes <= 6 MiB`, `role`, `use: "shared_catalog"`, `room_id: "shared"`, allowed `license`). A bad entry is listed in `report.skipped` with `source: "shared"` and a `shared_*` reason; it never stops the run.
   - Each entry needs a `url` for its `.glb`: https only, on `spawnbackrooms.com`, `www.spawn.co`, or a `github.com` / `raw.githubusercontent.com` / `media.githubusercontent.com` path under `/Spawn-Backrooms/`. A missing URL is `shared_url_missing`; any other is `shared_url_rejected`.
   - Entries are deduplicated by `sha256` against the hosted catalog (`report.shared_duplicate_count`) and `yardIndex.js`. A shared id that matches a hosted id with a different hash is skipped as `shared_id_conflict` so it cannot overwrite `yard/<id>.js`.
   - Downloads get the same exact `bytes` + SHA-256 + GLB checks as hosted assets.
   - If the shared catalog can't be fetched or parsed, `report.shared_catalog_error` says why and the hosted sync carries on.

   It is off by default. To turn it on, add this to `vars` in `wrangler.jsonc` (leave `AUTO_PUBLISH` as it is):

   ```jsonc
   "SHARED_CATALOG_URL": "https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/lattice/catalog/shared-assets.v1.json"
   ```
5. Commits `yard/<id>.js` + updated `yardIndex.js` back to `@backroom/lattice` via `git-receive-pack` and (when `AUTO_PUBLISH="true"`) calls `POST /api/sdk/v1/{world}/agent/verb/publish`.

## Secrets

Set via `wrangler secret put` (never commit secrets):

- `SPAWN_TOKEN` — Spawn.co API bearer token for asset uploads and publish.
- `SPAWN_GIT_AUTH` — HTTP `Authorization` header value (e.g. `Basic ...`) for `git.spawn.co/@backroom/lattice.git`.
- `SYNC_SECRET` — Bearer token protecting `POST /sync`.

## Local checks

```sh
npm ci --ignore-scripts
npm run check:types
npm test
```

## Endpoints

- `GET /health` — returns `{ ok: true, service: "spawn-lattice-sync" }`.
- `POST /push` and `POST /undo` — see above.
- `POST /sync` (header `Authorization: Bearer <SYNC_SECRET>`, optional `?dry_run=1`) — runs one sync cycle and returns a structured JSON report.
