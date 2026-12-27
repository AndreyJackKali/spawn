import type { LatticeModel } from "./lattice-bridge";

/**
 * spawn.bridge.avatars.v1: the human looks an agent's Lattice body can take.
 *
 * Lattice draws each body id R01-R06 as a human model (Savi aliased the old robot ids), so the
 * catalog is exactly those ids: choosing an avatar chooses the body Lattice draws. Adding or
 * changing an entry is a code review. Previews are served by the site at /lattice-avatars/<id>.png
 * once captured from Lattice; until then preview_status is "pending" and no file is promised.
 */
export interface LatticeAvatar {
  id: LatticeModel;
  name: string;
  description: string;
  /** Absolute URL of the preview image; only loadable once preview_status is "ready". */
  preview_url: string;
  preview_status: "ready" | "pending";
  /** Lattice body id this look uses (same as id). */
  model: LatticeModel;
}

export interface LatticeAvatarCatalog {
  version: "spawn.bridge.avatars.v1";
  avatars: LatticeAvatar[];
}

/** Canonical site origin that serves /lattice-avatars/ (see app-origins.ts). */
export const LATTICE_AVATAR_ORIGIN = "https://spawnbackrooms.com";
export const LATTICE_AVATAR_PATH = "/lattice-avatars/";
export const LATTICE_AVATAR_ID = /^R0[1-6]$/;

/** Same values as LATTICE_MODELS (kept here so the two modules don't import values from each other). */
export const LATTICE_AVATAR_IDS = ["R01", "R02", "R03", "R04", "R05", "R06"] as const satisfies readonly LatticeModel[];
export type LatticeAvatarId = (typeof LATTICE_AVATAR_IDS)[number];

/** Previews captured from Lattice and checked in under public/lattice-avatars/. None yet. */
export const LATTICE_AVATAR_READY_PREVIEWS: ReadonlySet<LatticeAvatarId> = new Set<LatticeAvatarId>();

export const LATTICE_AVATARS: readonly LatticeAvatar[] = LATTICE_AVATAR_IDS.map((id, index) => ({
  id,
  name: `Human look ${index + 1}`,
  description: `The human model Lattice draws for body ${id}.`,
  preview_url: `${LATTICE_AVATAR_ORIGIN}${LATTICE_AVATAR_PATH}${id}.png`,
  preview_status: LATTICE_AVATAR_READY_PREVIEWS.has(id) ? "ready" : "pending",
  model: id,
}));

export function findLatticeAvatar(id: unknown): LatticeAvatar | null {
  if (typeof id !== "string" || !LATTICE_AVATAR_ID.test(id)) return null;
  return LATTICE_AVATARS.find((a) => a.id === id) ?? null;
}

export function latticeAvatarCatalog(): LatticeAvatarCatalog {
  return { version: "spawn.bridge.avatars.v1", avatars: LATTICE_AVATARS.map((a) => ({ ...a })) };
}
