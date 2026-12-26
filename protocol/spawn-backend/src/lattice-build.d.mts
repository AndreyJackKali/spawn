export type LatticeModelRole = "part" | "shell" | "exterior";
export interface LatticeBuildModel {
  id: string;
  role: LatticeModelRole;
  sha256: string;
  bytes: number;
  tris: number;
  size_m: number[];
  fallback_shape: string | null;
  license: string;
  source: string;
  /** Present when the .glb travels with the build; absent when Lattice already has it. */
  file?: string;
}
export interface LatticeBuildRoom {
  name: string;
  tint: number;
  guide: number;
  bays: number[];
  parts: unknown[][];
  /** [piece number, model id, glow]; in the game's file the model is its SHA-256 instead. The same goes for shell and exterior. */
  models: [number, string, number][];
  shell: [string, number] | null;
  exterior: [string, number] | null;
  lights: unknown[][];
  audio?: { track_id: string; volume: number };
}
export interface LatticeBuild {
  schema_version: string;
  id: string;
  kind: "room" | "model";
  rev: number;
  title: string;
  summary: string;
  made_by: string;
  license: string;
  source: string;
  upload_ok: boolean;
  room?: LatticeBuildRoom;
  models: LatticeBuildModel[];
}
export interface LatticeGameEntry {
  id: string;
  kind: "room" | "model";
  rev: number;
  title: string;
  made_by: string;
  license: string;
  room?: LatticeBuildRoom;
  models: Pick<LatticeBuildModel, "id" | "role" | "sha256" | "size_m" | "fallback_shape">[];
}
export interface LatticeApproval {
  id: string;
  rev: number;
  digest: string;
  approved_by: string;
  approved_on: string;
}
export declare const BUILD_SCHEMA: string;
export declare const APPROVED_SCHEMA: string;
export declare const MAX_BUILD_BYTES: number;
export declare const MAX_GLB_BYTES: number;
export declare const MAX_PART_TRIS: number;
export declare const MAX_ROOM_TRIS: number;
export declare const MAX_PARTS: number;
export declare const MAX_PLACEMENTS: number;
export declare const MAX_LIGHTS: number;
export declare const MAX_MODELS: number;
export declare const MAX_ROOMS: number;
export declare const HOME_ROOM_ID: string;
export declare const LICENSES: string[];
export declare const MUSIC_TRACKS: string[];
export declare const SHAPES: string[];
export declare const ENVELOPE: Record<
  "half_x" | "half_z" | "max_y" | "max_dimension" | "entrance_half_x" | "entrance_front_z" | "entrance_bottom_below" | "entrance_top_above",
  number
>;
export declare function blockedText(text: string): string | null;
export declare function placementErrors(placement: number[], size: number[], at: string, options?: { light?: boolean }): string[];
export declare function buildErrors(build: unknown): string[];
export declare function canonicalJson(value: unknown): string;
export declare function buildDigest(value: unknown): Promise<string>;
export declare function buildFromInterior(
  interior: {
    version: string; interior_rev: number; tint: number; guide: number; bays_csv: string; parts_json: string;
    assets_json: string; room_assets_json: string; lights_json: string; audio_json?: string;
  },
  assets: readonly {
    id: string; role: string; sha256: string; bytes: number; tris: number; size_m: readonly number[];
    fallback_shape: string | null; license: string; source: string;
  }[],
  about: { name: string; id?: string; title: string; summary: string; made_by: string; license?: string; source: string; upload_ok: boolean },
): LatticeBuild;
export declare function gameEntry(build: LatticeBuild): LatticeGameEntry;
export declare function approvedListErrors(list: unknown): string[];
