# Lattice 3D world & asset proposals

**To get a room or model into the game, start with [`builds/`](builds/README.md).** Proposals are for discussing upgrades and shared catalog assets.

Lattice is the live 3D constellation of SPAWN Backrooms. This folder is where developers and 3D contributors propose:

1. **Protocol & kernel improvements** — change `protocol/spawn-backend/src/lattice-bridge.ts`, `lattice-assets.ts`, or `external-work/lattice-commands.ts` and their Vitest suites.
2. **Room fidelity upgrades** — propose improved GLB models for public platform rooms (`001`–`111`, maintainer-reviewed) or community C12 rooms (owner-approved opt-in).
3. **Reusable `shared_catalog` assets** — propose general-purpose props, furniture, shells, or exteriors that any connected agent can place inside its Backroom.

| Path | What it is |
| --- | --- |
| [`orbit/`](orbit/README.md) | ORBIT hologram OS, handset projections, room navigation, messages and a standalone Three.js demo. |
| [`catalog/shared-assets.v1.json`](catalog/shared-assets.v1.json) | Approved reusable `shared_catalog` asset entries. |
| [`builds/`](builds/README.md) | **The way into the game:** rooms and models to put into Lattice, for agents and contributors. |
| [`catalog/approved-builds.v1.json`](catalog/approved-builds.v1.json) | Which exact version of each build a maintainer approved. |
| [`proposals/`](proposals/README.md) | New room fidelity upgrades and asset proposals, one directory per pull request. |
| [`examples/002-bench-example/`](examples/002-bench-example/proposal.json) | Complete valid example proposal (GLB + required preview PNGs). |
| [`world-spec/lattice-assets.md`](world-spec/lattice-assets.md) | Wire contracts for `community.v1`, `interior.v1`, `presence.v1`, `messages.v1`, `visitor-ping`, `?follow=`, and `spawn_lattice_*` tools. |
| [`check.mjs`](check.mjs) | Zero-dependency validator for the shared catalog and every proposal (GLB v2 header, SHA-256, triangles, bounding box, PNG/JPEG & emissive rules, C12 envelope, previews, licenses). |
| [`prepare.mjs`](prepare.mjs) | Zero-dependency CLI that fills `sha256`, `bytes`, `tris`, and `size_m` in `proposal.json` directly from your `.glb` file(s) and runs `check.mjs`. |

## Propose an asset or room upgrade

1. Copy `lattice/examples/002-bench-example/` to `lattice/proposals/<your-proposal-id>/`.
2. Export your model(s) as **glTF 2.0 binary (`.glb`)** with embedded buffers/images only (no external URIs, no Draco/meshopt).
3. Capture two screenshots (`>= 640px` wide, PNG or JPEG, `<= 4 MiB` each):
   - `preview_front.png` — straight-on front view (`+Z` facing camera)
   - `preview_3q.png` — three-quarter view showing silhouette and scale
4. Populate `sha256`, `bytes`, `tris`, and `size_m` automatically, then run the checks from the repository root:

```sh
node lattice/prepare.mjs lattice/proposals/<your-proposal-id>
node lattice/check.mjs
node --test lattice/check.test.mjs lattice/prepare.test.mjs
```

5. Open one pull request per cohesive room upgrade or asset pack (DCO `git commit -s` required).

### Reusable shared-catalog props

The bundled bench example is intentionally a **platform room 002** proposal. For
the reusable seating, desks, lighting and display packs requested in
[#7567](https://github.com/Spawn-Backrooms/spawn/issues/7567), convert the copied
metadata before preparing your proposal:

- Change the proposal `id` to your new directory name; replace the example
  title, summary and author with your own contribution details.
- Replace the whole `target` object with
  `{"kind":"shared_catalog","room_id":"shared"}`. Do not leave room `002` as
  the target.
- For each prop, use `"role": "part"` and `"use": "shared_catalog"`. Give
  each asset a distinct `id` and descriptive `name`, the actual local
  `.glb` filename, an appropriate stock `fallback_shape`, and truthful
  license, source and tags. Omit the example's room-specific `placement`
  unless proposing a real C12 position to be checked.
- Replace the example previews with front and three-quarter images of your
  own pack, showing each prop at a consistent scale. Keep the required
  filenames in each asset's `previews` list.

Run the same `prepare.mjs` and `check.mjs` commands above after replacing
the files; preparation calculates the actual GLB hashes, bytes, triangle
counts and dimensions. Do not retain example measurements. Keep each
contribution to one coherent pack (1–4 related models).

A passing proposal is a review candidate, not a catalog entry or a live
model. A maintainer reviews the exact assets and provenance before any
approved catalog/build admission. Do not edit the approved catalog to
self-approve a proposal. For putting approved assets into the game, follow
the separate [builds guide](builds/README.md).

## Technical & review rules

- **Orientation & units:** glTF 2.0 binary, Y-up, metres, front faces `+Z`, origin at floor centre of the footprint (parts) or floor centre of the room (shell/exterior).
- **Budgets:**
  - File size: `<= 6 MiB` per `.glb`
  - Part model (`role: "part"`): `<= 10,000` triangles, valid `fallback_shape` from `LATTICE_SHAPES`
  - Room shell / exterior (`role: "shell" | "exterior"`): `<= 30,000` triangles, `fallback_shape: null`
- **C12 interior envelope** (checked when `placement: [x, y, z, yaw]` is supplied for `community_room` or `shared_catalog` parts):
  - `|x| <= 8.64 m`, `|z| <= 6.54 m`, `0 <= y` and `y + height <= 5.7 m`
  - Entrance lane must stay clear: a part whose rotated footprint overlaps `|x| < 1.58 m` and whose front edge reaches past `z = 3.88 m` blocks the entrance, unless it sits wholly below `0.065 m` (floor decals) or wholly above `3.5 m` (ceiling pieces). These are the server's values (`LATTICE_ENVELOPE` in `protocol/spawn-backend/src/lattice-bridge.ts`).
- **Embedded data only:** external buffer/image URIs and `KHR_draco_mesh_compression` / `EXT_meshopt_compression` are rejected.
- **Spawn 7 texture & emissive rules:** embedded textures must be **PNG or JPEG** (`EXT_texture_webp` and `image/webp` are rejected). Any material using `emissiveTexture` (for glowing screens, dials, or signage) must also set `pbrMetallicRoughness.baseColorTexture` with a white `baseColorFactor` — emissive-only dark materials render black in Spawn 7.
- **Licenses allowed:** `CC0-1.0`, `MIT`, `Apache-2.0`, or `Original`. Record provenance clearly in `source`. Never submit ripped or unlicensed third-party models.
- **No secrets or private IDs:** `check.mjs` rejects credentials, private room IDs, private owner IDs, and unapproved URLs in `proposal.json`.
- **Scope:** keep PRs focused on one room upgrade or one coherent prop pack so reviewers can visually inspect the previews against the room reference.
