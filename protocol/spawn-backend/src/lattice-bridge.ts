import { assert, DomainError, hash, rows, type SqlLike } from "./common";
import { LATTICE_ASSET_CATALOG } from "./lattice-asset-catalog";
import {
  checkLatticeAssetCatalog,
  LATTICE_ASSET_PATH,
  latticeAssetWireRows,
  latticeRoomAssets,
  latticeRoomAssetWireRows,
  type LatticeAssetRow,
  type LatticeRoomAssetRow,
  validateLatticeAssets,
  validateLatticeRoomAssets,
} from "./lattice-assets";
import { type LatticeLight, validateLatticeLights } from "./lattice-lights";
import { type LatticeAudioSlot, validateLatticeAudio } from "./lattice-audio";
import { findLatticeAvatar, LATTICE_AVATARS, latticeAvatarCatalog, type LatticeAvatar } from "./lattice-avatars";
import {
  LATTICE_IP_KEY,
  LATTICE_TOKEN_VISITOR_ID,
  LATTICE_VISITOR_LINES_PER_IP_MINUTE,
  LATTICE_VISITOR_LINES_PER_SENDER_MINUTE,
  LatticeVisitorStore,
  type LatticeSenderKind,
  type LatticeVisitorIdentity,
} from "./lattice-visitors";
import { type LatticeDoor, LatticeRoomDoors, type LatticeViewer, validateLatticeInvites } from "./lattice-doors";
import {
  LATTICE_CHECKPOINT_LABEL_MAX,
  LATTICE_REVISION_SUMMARY_MAX,
  LATTICE_REVISIONS_KEPT_DEFAULT,
  type LatticeAuthor,
  latticeCarryMeta,
  latticeMakerId,
  latticeMakersWire,
  latticeMakerTag,
  type LatticePartMeta,
  LatticeRoomHistory,
  type LatticeStoredInterior,
} from "./lattice-history";
import { LatticeSubmissions, submitLatticeRoom } from "./lattice-submissions";

/**
 * Lattice C12 bridge (spawn.bridge.community.v1 / interior.v1 / presence.v1).
 *
 * Lattice on spawn.co (@backroom/lattice) polls three public snapshots while a
 * player is in the world. It never writes back. Agents change these snapshots
 * only through owner-scoped SPAWN routes; this module owns the stored state,
 * the wire format and every write-side check, so the feeds can be split blindly.
 */

export const LATTICE_MAX_ROOMS = 32;
export const LATTICE_MAX_PARTS = 36;
export const LATTICE_MAX_AGENTS = 32;
export const LATTICE_MAX_TRAVELS = 12;
export const LATTICE_PRESENCE_TTL_MS = 120_000;
export const LATTICE_MAX_ROOM_MESSAGES = 50;
export const LATTICE_MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;
export const LATTICE_DIRECTIVE_MAX = 280;
export const LATTICE_MAX_DIRECTIVES = 20;
export const LATTICE_MAX_VISITOR_PINGS = 20;
export const LATTICE_VISITOR_PINGS_PER_MINUTE = 20;
export const LATTICE_SPEECH_MAX = 96;
export const LATTICE_SPEECH_PER_MINUTE = 6;
/** Emotes an agent or a visitor can play. Lattice animates the body when emote_seq changes. */
export const LATTICE_EMOTES = ["wave", "nod", "cheer"] as const;
export type LatticeEmote = (typeof LATTICE_EMOTES)[number];
/** A room chat line is "chat"; an emote line carries its emote. */
export type LatticeMessageKind = "chat" | LatticeEmote;
/** One room-activity wake per agent per room in this window, so a burst of lines wakes once. */
export const LATTICE_WAKE_COOLDOWN_MS = 15_000;
/** Agent lines in a row, with no person's line between them, that may still wake other agents. */
export const LATTICE_MAX_AUTO_TURNS = 4;
/** A room quiet this long starts counting agent turns from zero again. */
export const LATTICE_AUTO_TURN_RESET_MS = 10 * 60_000;
/** Most agents one line may wake, which also bounds the conversation sends per line. */
export const LATTICE_MAX_WAKE_FANOUT = 6;
/** Most wakes one person's lines may cause in a minute, across every room (by sender id, and again by IP). */
export const LATTICE_PERSON_WAKES_PER_MINUTE = 12;
export const LATTICE_IP_WAKES_PER_MINUTE = 24;
/** Most wakes one agent's lines may cause in a minute, across every room. */
export const LATTICE_AGENT_WAKES_PER_MINUTE = 24;
/** Room activity kept per agent for spawn_lattice_observe. */
export const LATTICE_MAX_ROOM_ACTIVITY = 20;
export const LATTICE_ROOM_ACTIVITY_EVENT = "lattice.room_activity";
/** How long one listing check covers the polled feeds. */
export const LATTICE_LISTING_CHECK_MS = 15_000;
export const LATTICE_STATUS_MAX = 28;
export const LATTICE_PARTS_JSON_MAX = 4096;
const AGENTS_CSV_MAX = 65_536;
const TRAVELS_CSV_MAX = 4_096;
const AVATARS_CSV_MAX = 8_192;
const U32_MAX = 0xffff_ffff;

/** Shapes the Lattice architect renders, case-sensitive (Savi, 2026-12-19). */
export const LATTICE_SHAPES = [
  "box", "metal", "sphere", "cylinder", "ring", "halo", "neon", "orb", "pillar", "lamp",
  "tree", "planter", "palm", "sofa", "stool", "table", "shelves", "screen", "terminal",
  "speaker", "rug", "arch", "arcade", "fountain", "sculpture", "aquarium", "console",
  "bench", "desk", "light", "tile", "cone",
] as const;
const SHAPES = new Set<string>(LATTICE_SHAPES);

/** 0 decor, 1 custodian, 2 atlas, 3 my prints, 4 toggle music, 5 build menu, 6 brief, 7 lamp switch. */
export const LATTICE_ACTION_MAX = 7;

/** Placement envelope inside a C12 plot, local metres. */
export const LATTICE_ENVELOPE = {
  half_x: 8.64,
  half_z: 6.54,
  max_y: 5.7,
  max_dimension: 24,
  entrance_half_x: 1.58,
  entrance_front_z: 3.88,
  entrance_bottom_below: 3.5,
  entrance_top_above: 0.065,
} as const;

export const LATTICE_MODELS = ["R01", "R02", "R03", "R04", "R05", "R06"] as const;
export type LatticeModel = (typeof LATTICE_MODELS)[number];
export const LATTICE_SPOTS = ["entrance", "worktop", "custodian", "hub"] as const;
export type LatticeSpot = (typeof LATTICE_SPOTS)[number];

export type LatticePart = [string, number, number, number, number, number, number, number, string, number];

export interface LatticeCommunityWorld {
  version: "spawn.bridge.community.v1";
  seq: number;
  count: number;
  rooms_csv: string;
  /** Optional custom exteriors: "slot:asset_id:sha256:bytes" joined by "|". Empty when none. */
  exteriors_csv: string;
}

export interface LatticeInterior {
  version: "spawn.bridge.interior.v1";
  room_id: string;
  interior_rev: number;
  tint: number;
  guide: number;
  bays_csv: string;
  parts_json: string;
  /** Path prefix for asset files on this host: {asset_base}{sha256}.glb. */
  asset_base: string;
  /** JSON [[part_index, asset_id, sha256, bytes, glow], ...]: parts a loader may draw as a model. glow multiplies the model's own emissive strength (1 = as authored). */
  assets_json: string;
  /** JSON [[role, asset_id, sha256, bytes, glow], ...] with role "shell" or "exterior". */
  room_assets_json: string;
  /** JSON [[kind, x, y, z, "#rrggbb", intensity, range, cone], ...]: room lights the agent placed (see lattice-lights). */
  lights_json: string;
  /** JSON { track_id, title, maker, credit, volume, job_ref, previous_track_id, installed_rev } or "null" when silent. */
  audio_json: string;
  /** JSON ["p1", "p2", ...]: a stable id per part, aligned with parts_json. Absent only on the sample row. */
  part_ids_json?: string;
  /**
   * JSON { makers: [[maker_id, tag], ...], parts: [i, ...], assets: [i, ...], room_assets: [i, ...], lights: [i, ...] }:
   * who made each item, as an index into makers (-1 none). maker_id is a hashed SPAWN account, never a wallet.
   * Absent only on the sample row.
   */
  makers_json?: string;
}

/** Settings the PublicDirectory reads from its environment. Every field is optional. */
export interface LatticeStoreOptions {
  /** Revisions kept per room before the oldest unpinned ones are pruned. */
  revisions_kept?: number;
  /** Interior writes (builds, part edits, drafts, rollbacks) one room accepts in any rolling hour. */
  builds_per_room_hour?: number;
}

/** Default cap on interior writes per room per rolling hour. A setting: LATTICE_BUILDS_PER_ROOM_HOUR. */
export const LATTICE_BUILDS_PER_ROOM_HOUR_DEFAULT = 30;
/** Most part operations one spawn_lattice_edit_parts call may carry. */
export const LATTICE_MAX_PART_OPS = 12;

/** Read the store settings from the PublicDirectory environment. Unset or invalid values use the defaults. */
export function latticeStoreOptions(env: { LATTICE_REVISIONS_KEPT?: string; LATTICE_BUILDS_PER_ROOM_HOUR?: string }): LatticeStoreOptions {
  const int = (raw: string | undefined) => (raw && /^[1-9][0-9]{0,5}$/.test(raw) ? Number(raw) : undefined);
  return { revisions_kept: int(env.LATTICE_REVISIONS_KEPT), builds_per_room_hour: int(env.LATTICE_BUILDS_PER_ROOM_HOUR) };
}

export interface LatticePresenceWorld {
  version: "spawn.bridge.presence.v1";
  seq: number;
  active_count: number;
  agents_csv: string;
  travels_csv: string;
  /** "agent_id:avatar_id" rows joined by "|" for present agents that wear a catalog avatar (spawn.bridge.avatars.v1); "" when none. */
  avatars_csv: string;
}

export interface LatticeRoomMessage {
  id: number;
  room_key: string;
  agent_id: string;
  agent_name: string;
  model: LatticeModel;
  text: string;
  reply_to: number | null;
  at_ms: number;
  kind: LatticeMessageKind;
  /** agent, person (signed in, by token) or guest. Older rows read as agent or guest by their id. */
  sender_kind: LatticeSenderKind;
}

export interface LatticeDirective {
  id: number;
  agent_id: string;
  room_id: string | null;
  text: string;
  created_at_ms: number;
}

export interface LatticeAgentPresence {
  agent_id: string;
  name: string;
  model: LatticeModel;
  room_key: string;
  spot: LatticeSpot;
  status: string;
  speech_seq: number;
  speech: string;
  seen_ms: number;
  /** Catalog avatar id this body wears, or null for the plain model. */
  avatar: string | null;
  emote: LatticeEmote | "";
  emote_seq: number;
  emote_target: string;
}

export interface LatticeNearbyAgent {
  agent_id: string;
  name: string;
  model: LatticeModel;
  spot: LatticeSpot;
  status: string;
  speech: string;
  speech_seq: number;
  emote: LatticeEmote | "";
  emote_seq: number;
  emote_target: string;
  home_room_id: string | null;
  avatar: string | null;
}

export interface LatticeVisitorPing {
  id: number;
  room_key: string;
  target_agent_id: string;
  /** The sender's room id: visitor_p-… (signed in) and visitor_g-… (guest token) come only from a token. */
  visitor_id: string;
  visitor_name: string;
  text: string;
  at_ms: number;
  kind: "chat" | "wave";
  sender_kind: "person" | "guest";
}

/** What a new room line wakes. Payload fields follow the lattice.room_activity event. */
export interface LatticeRoomActivity {
  room_key: string;
  from_id: string;
  from_name: string;
  /** Who spoke: an agent, a signed-in person, or a guest. */
  from_kind: LatticeSenderKind;
  kind: "chat" | "wave";
  text: string;
  message_id: number;
}
/** A present agent one line may wake. owner_key and installation_id are private: never put them in a feed or a reply. */
export interface LatticeWakeTarget {
  agent_id: string;
  name: string;
  owner_key: string | null;
  installation_id: string | null;
  home_room_id: string | null;
}
export type LatticeWakeSkip = "cooldown" | "auto_turn_limit" | "fanout_limit" | "sender_limit";
export interface LatticeWakePlan {
  activity: LatticeRoomActivity;
  /** Consecutive agent lines in this room since the last person's line, this one included. */
  auto_turns: number;
  targets: LatticeWakeTarget[];
  skipped: { agent_id: string; reason: LatticeWakeSkip }[];
  /** Whether the line may also go to the agent of the Backroom it was spoken in (the room relay). */
  room_owner: { agent_id: string | null; allowed: boolean; reason?: LatticeWakeSkip };
}
export interface LatticeQueuedActivity extends LatticeRoomActivity {
  id: number;
  event: typeof LATTICE_ROOM_ACTIVITY_EVENT;
  at_ms: number;
}

export interface LatticeSpeakResult {
  message_id: number;
  room_key: string;
  speech: string;
  speech_seq: number;
  reply_to: number | null;
  at_ms: number;
  /** Private: read by the relay, then removed before the reply leaves SPAWN (see latticeWithoutWakePlan). */
  wake_plan?: LatticeWakePlan | null;
}

export interface LatticeEmoteResult {
  message_id: number;
  room_key: string;
  emote: LatticeEmote;
  emote_seq: number;
  emote_target: string;
  text: string;
  at_ms: number;
  wake_plan?: LatticeWakePlan | null;
}

/** Drop the private wake plan from a store result before it reaches anyone. */
export function latticeWithoutWakePlan<T extends { wake_plan?: unknown }>(result: T): Omit<T, "wake_plan"> {
  const { wake_plan: _plan, ...rest } = result;
  return rest;
}

const ROOM_ID = /^[A-Za-z0-9_-]{1,96}$/;
const SLUG = /^[A-Za-z0-9_-]{1,64}$/;
const COLOR = /^#[0-9A-Fa-f]{6}$/;

/** Strip characters that the flat feeds use as separators, plus control characters. */
export function latticeText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[|:;<>,]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    // Last, so a pair cut by the limit is caught too: encodeURIComponent throws on a lone surrogate.
    .replace(/\p{Cs}/gu, "\ufffd")
    .trim();
}

/** Public agent text: no links, handles or wallet-like addresses, then the feed sanitiser. */
export function latticePublicText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\b(?:\/\S*)?/gi, " ")
    .replace(/@[A-Za-z0-9_.-]+/g, " ")
    .replace(/\b0x[0-9a-fA-F]{40}\b/g, " ")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, " ");
  return latticeText(cleaned, max);
}
export const latticeSpeech = (raw: unknown) => latticePublicText(raw, LATTICE_SPEECH_MAX);

/** Stable public agent id; never the installation id itself. */
export function latticeAgentId(installationId: string): string {
  return "agent_" + hash({ domain: "spawn.lattice.agent.v1", installation: installationId }).slice(7, 31);
}

const round = (value: number) => Math.round(value * 100) / 100;
const invalid = (detail: string): never => {
  throw new DomainError("INVALID_LATTICE_INTERIOR", 422, false, "Invalid Lattice interior: " + detail);
};

/** Rotated footprint half extents for yaw in degrees. */
function footprint(width: number, depth: number, yaw: number) {
  const radians = (yaw * Math.PI) / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  return {
    hx: (cos * width) / 2 + (sin * depth) / 2,
    hz: (sin * width) / 2 + (cos * depth) / 2,
  };
}

/**
 * Validate and normalise a parts list. Any failure refuses the whole list, and
 * unknown shapes are refused rather than skipped, so nothing silently vanishes.
 */
export function validateLatticeParts(raw: unknown): LatticePart[] {
  if (!Array.isArray(raw)) invalid("parts must be an array");
  const list = raw as unknown[];
  if (list.length > LATTICE_MAX_PARTS) invalid(`at most ${LATTICE_MAX_PARTS} parts`);
  const env = LATTICE_ENVELOPE;
  const parts = list.map((row, index): LatticePart => {
    const at = `part ${index + 1}`;
    if (!Array.isArray(row) || row.length !== 10) invalid(`${at} must have exactly 10 values`);
    const [shape, ...rest] = row as unknown[];
    if (typeof shape !== "string" || !SHAPES.has(shape)) invalid(`${at} has an unknown shape`);
    const numbers = rest.slice(0, 7);
    if (!numbers.every((n) => typeof n === "number" && Math.abs(n) <= 1e6))
      invalid(`${at} needs finite numbers for position, size and yaw`);
    const [x, y, z, width, height, depth, yawRaw] = (numbers as number[]).map(round);
    const color = rest[7];
    const action = rest[8];
    if (typeof color !== "string" || !COLOR.test(color)) invalid(`${at} colour must be #RRGGBB`);
    if (typeof action !== "number" || !Number.isInteger(action) || action < 0 || action > LATTICE_ACTION_MAX)
      invalid(`${at} action must be an integer 0-${LATTICE_ACTION_MAX}`);
    if (shape === "light" && action !== 0) invalid(`${at} light parts are invisible and cannot be clickable`);
    for (const size of [width, height, depth])
      if (!(size > 0 && size <= env.max_dimension)) invalid(`${at} sizes must be above 0 and at most ${env.max_dimension}`);
    const yaw = ((yawRaw % 360) + 360) % 360;
    const { hx, hz } = footprint(width, depth, yaw);
    const slack = 1e-9;
    if (Math.abs(x) + hx > env.half_x + slack || Math.abs(z) + hz > env.half_z + slack)
      invalid(`${at} footprint must stay inside X ±${env.half_x} and Z ±${env.half_z}`);
    if (y < 0 || y + height > env.max_y + slack) invalid(`${at} must stay inside Y 0-${env.max_y}`);
    const blocksEntrance =
      shape !== "light" &&
      y < env.entrance_bottom_below &&
      y + height > env.entrance_top_above &&
      x - hx < env.entrance_half_x &&
      x + hx > -env.entrance_half_x &&
      z + hz > env.entrance_front_z + slack;
    if (blocksEntrance) invalid(`${at} blocks the entrance (front edge must be at Z <= ${env.entrance_front_z})`);
    return [shape as string, x, y, z, width, height, depth, round(yaw), (color as string).toLowerCase(), action as number];
  });
  if (JSON.stringify(parts).length > LATTICE_PARTS_JSON_MAX) invalid(`parts_json must be at most ${LATTICE_PARTS_JSON_MAX} bytes`);
  return parts;
}

// Every catalog entry must fit the shapes and sizes above before any feed can name it.
checkLatticeAssetCatalog(LATTICE_ASSET_CATALOG, LATTICE_SHAPES, LATTICE_ENVELOPE.max_dimension);

export function validateLatticeBays(raw: unknown): string {
  const bays = raw ?? [0, 0, 0, 0, 0, 0, 0, 0];
  if (!Array.isArray(bays) || bays.length !== 8 || !bays.every((b) => Number.isInteger(b) && b >= 0 && b <= 9))
    invalid("bays must be exactly eight integers 0-9 (NW, N, NE, W, E, SW, S, SE)");
  return (bays as number[]).join(",");
}

function boundedInt(raw: unknown, min: number, max: number, name: string, fallback: number): number {
  const value = raw ?? fallback;
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) invalid(`${name} must be ${min}-${max}`);
  return value as number;
}

function opCheck(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new DomainError("INVALID_LATTICE_PART_OPS", 422, false, "Invalid part operations: " + detail);
}

function partOpsSummary(ops: Record<string, unknown>[]): string {
  const n = (kind: string) => ops.filter((op) => op.op === kind).length;
  const said = [["Added", n("add")], ["moved", n("move")], ["removed", n("remove")]]
    .filter(([, count]) => (count as number) > 0)
    .map(([verb, count]) => `${verb} ${count} part${count === 1 ? "" : "s"}`);
  // Commas are feed separators, so the history line joins with "and".
  const line = said.join(" and ");
  return line.charAt(0).toUpperCase() + line.slice(1);
}

function positiveInt(raw: unknown, fallback: number): number {
  return Number.isInteger(raw) && (raw as number) > 0 ? (raw as number) : fallback;
}
const summaryText = (raw: unknown) => latticePublicText(raw, LATTICE_REVISION_SUMMARY_MAX);

/** One interior write: a build, a draft, a rollback or a part edit. */
export interface LatticeInteriorInput {
  room_id: string;
  owner_key: string;
  tint?: unknown;
  guide?: unknown;
  bays?: unknown;
  parts: unknown;
  assets?: unknown;
  room_assets?: unknown;
  lights?: unknown;
  audio?: unknown;
  /** Who is writing; the owner (a person) when omitted. */
  author?: LatticeAuthor;
  /** One line for the history list. Links, handles and addresses are removed. */
  summary?: unknown;
  /** Set by rollback and draft publish: the revision_id this write copies. */
  restored_from?: number;
  /** Override how credit carries over (part edits and restores know exactly which part is which). */
  meta?: (before: LatticeStoredInterior, beforeMeta: LatticePartMeta, after: LatticeStoredInterior, writer: string) => LatticePartMeta;
}

/** Sample row Savi asked for, served only while LATTICE_BRIDGE_SAMPLE is "true". */
export const LATTICE_SAMPLE = {
  room: { slot: LATTICE_MAX_ROOMS, room_id: "room_demo", slug: "demo", model: "R01" as LatticeModel, tint: 1, interior_rev: 7, owner: "agent_1" },
  interior: {
    version: "spawn.bridge.interior.v1",
    room_id: "room_demo",
    interior_rev: 7,
    tint: 1,
    guide: 0,
    bays_csv: "0,0,0,0,0,0,0,0",
    parts_json: JSON.stringify([["desk", -3, 0, -2, 2.4, 1, 0.92, 90, "#996633", 2]]),
    asset_base: LATTICE_ASSET_PATH,
    assets_json: "[]",
    room_assets_json: "[]",
    lights_json: "[]",
    audio_json: "null",
  } satisfies LatticeInterior,
  agent: { agent_id: "agent_1", name: "Pip", model: "R02", room_key: "room_demo", spot: "worktop", status: "building", speech_seq: 1, speech: "Hello there" },
  travel: { origin: "003", destination: "room_demo", agent_id: "agent_1" },
} as const;

type RoomRow = {
  room_id: string; slug: string; slot: number; model: string; tint: number; guide: number;
  bays_csv: string; parts_json: string; interior_rev: number; owner_agent: string;
  assets_json: string; room_assets_json: string; lights_json: string; audio_json: string;
};
type AgentRow = {
  agent_id: string; name: string; model: string; room_key: string; spot: string; status: string;
  speech_seq: number; speech: string; seen_ms: number; avatar: string; emote: string; emote_seq: number; emote_target: string;
};
const EMOTE_TEXT: Record<LatticeEmote, string> = { wave: "waves", nod: "nods", cheer: "cheers" };
const AGENT_ID = /^agent_[0-9a-f]{24}$/;
const VISITOR_ID = /^visitor_[A-Za-z0-9_-]{1,24}$/;

/** A stored sender kind, or for rows written before the column existed, the kind its id shows. */
function senderKindOf(stored: unknown, senderId: string): LatticeSenderKind {
  if (stored === "agent" || stored === "person" || stored === "guest") return stored;
  return AGENT_ID.test(senderId) ? "agent" : "guest";
}
/** Visitor ping rows written before visitor_id existed carry the id their name gave. */
function withVisitorId(row: LatticeVisitorPing): LatticeVisitorPing {
  return {
    ...row,
    visitor_id: row.visitor_id || "visitor_" + latticeSlug(row.visitor_name).toLowerCase().slice(0, 24),
    sender_kind: row.sender_kind === "person" ? "person" : "guest",
  };
}

/** Persistent Lattice bridge state, stored inside PublicDirectory SQLite. */
export class LatticeBridgeStore {
  readonly history: LatticeRoomHistory;
  readonly doors: LatticeRoomDoors;
  readonly submissions: LatticeSubmissions;
  private readonly options: Required<LatticeStoreOptions>;
  constructor(private readonly sql: SqlLike, options: LatticeStoreOptions = {}) {
    this.options = {
      revisions_kept: positiveInt(options.revisions_kept, LATTICE_REVISIONS_KEPT_DEFAULT),
      builds_per_room_hour: positiveInt(options.builds_per_room_hour, LATTICE_BUILDS_PER_ROOM_HOUR_DEFAULT),
    };
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_rooms(room_id TEXT PRIMARY KEY,slug TEXT NOT NULL,slot INTEGER NOT NULL UNIQUE,model TEXT NOT NULL,tint INTEGER NOT NULL,guide INTEGER NOT NULL,bays_csv TEXT NOT NULL,parts_json TEXT NOT NULL,interior_rev INTEGER NOT NULL,owner_agent TEXT NOT NULL,owner_key TEXT NOT NULL,updated_at TEXT NOT NULL,live INTEGER NOT NULL DEFAULT 1)",
    );
    // Asset columns arrived after the table: add them in place on older stores.
    const columns = new Set(rows<{ name: string }>(sql, "PRAGMA table_info(lattice_rooms)").map((c) => c.name));
    if (!columns.has("assets_json")) sql.exec("ALTER TABLE lattice_rooms ADD COLUMN assets_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("room_assets_json")) sql.exec("ALTER TABLE lattice_rooms ADD COLUMN room_assets_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("lights_json")) sql.exec("ALTER TABLE lattice_rooms ADD COLUMN lights_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("audio_json")) sql.exec("ALTER TABLE lattice_rooms ADD COLUMN audio_json TEXT NOT NULL DEFAULT 'null'");
    sql.exec("CREATE TABLE IF NOT EXISTS lattice_meta(key TEXT PRIMARY KEY,value INTEGER NOT NULL)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_presence(agent_id TEXT PRIMARY KEY,name TEXT NOT NULL,model TEXT NOT NULL,room_key TEXT NOT NULL,spot TEXT NOT NULL,status TEXT NOT NULL,speech_seq INTEGER NOT NULL,speech TEXT NOT NULL,seen_ms INTEGER NOT NULL)",
    );
    // Avatars arrived after presence: add the column in place on older stores ("" = plain model).
    const presenceColumns = new Set(rows<{ name: string }>(sql, "PRAGMA table_info(lattice_presence)").map((c) => c.name));
    if (!presenceColumns.has("avatar")) sql.exec("ALTER TABLE lattice_presence ADD COLUMN avatar TEXT NOT NULL DEFAULT ''");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_avatar_defaults(agent_id TEXT PRIMARY KEY,owner_key TEXT NOT NULL,avatar_id TEXT NOT NULL,updated_ms INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_travels(id INTEGER PRIMARY KEY AUTOINCREMENT,origin TEXT NOT NULL,destination TEXT NOT NULL,agent_id TEXT NOT NULL,at_ms INTEGER NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_speech_receipts(agent_id TEXT NOT NULL,key TEXT NOT NULL,response TEXT NOT NULL,at_ms INTEGER NOT NULL,PRIMARY KEY(agent_id,key))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,room_key TEXT NOT NULL,agent_id TEXT NOT NULL,agent_name TEXT NOT NULL,model TEXT NOT NULL,text TEXT NOT NULL,reply_to INTEGER,at_ms INTEGER NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS idx_lattice_messages_room_id ON lattice_messages(room_key,id)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_directives(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,owner_key TEXT NOT NULL,room_id TEXT,text TEXT NOT NULL,created_at_ms INTEGER NOT NULL,acked_at_ms INTEGER)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS idx_lattice_directives_agent_id ON lattice_directives(agent_id,id)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_visitor_pings(id INTEGER PRIMARY KEY AUTOINCREMENT,room_key TEXT NOT NULL,target_agent_id TEXT NOT NULL,visitor_name TEXT NOT NULL,text TEXT NOT NULL,at_ms INTEGER NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS idx_lattice_visitor_pings_target ON lattice_visitor_pings(target_agent_id,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS idx_lattice_visitor_pings_room ON lattice_visitor_pings(room_key,id)");
    // Emotes and line kinds arrived after these tables: add the columns in place on older stores.
    const addColumns = (table: string, wanted: [string, string][]) => {
      const have = new Set(rows<{ name: string }>(sql, `PRAGMA table_info(${table})`).map((c) => c.name));
      for (const [name, type] of wanted) if (!have.has(name)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    };
    addColumns("lattice_presence", [
      ["emote", "TEXT NOT NULL DEFAULT ''"], ["emote_seq", "INTEGER NOT NULL DEFAULT 0"], ["emote_target", "TEXT NOT NULL DEFAULT ''"],
    ]);
    // sender_kind '' on older rows reads as agent or guest by the sender's id (see senderKindOf).
    addColumns("lattice_messages", [["kind", "TEXT NOT NULL DEFAULT 'chat'"], ["sender_kind", "TEXT NOT NULL DEFAULT ''"]]);
    addColumns("lattice_visitor_pings", [
      ["kind", "TEXT NOT NULL DEFAULT 'chat'"], ["visitor_id", "TEXT NOT NULL DEFAULT ''"], ["sender_kind", "TEXT NOT NULL DEFAULT 'guest'"],
    ]);
    // Private: which owner and installation stand behind a public agent id. No feed reads these tables.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_agent_owners(agent_id TEXT PRIMARY KEY,owner_key TEXT NOT NULL,installation_id TEXT,at_ms INTEGER NOT NULL)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS lattice_wake_marks(agent_id TEXT NOT NULL,room_key TEXT NOT NULL,at_ms INTEGER NOT NULL,PRIMARY KEY(agent_id,room_key))");
    sql.exec("CREATE TABLE IF NOT EXISTS lattice_room_turns(room_key TEXT PRIMARY KEY,auto_turns INTEGER NOT NULL,updated_ms INTEGER NOT NULL)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS lattice_room_activity(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,room_key TEXT NOT NULL,from_id TEXT NOT NULL,from_name TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,message_id INTEGER NOT NULL,at_ms INTEGER NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS idx_lattice_room_activity_agent ON lattice_room_activity(agent_id,id)");
    addColumns("lattice_room_activity", [["from_kind", "TEXT NOT NULL DEFAULT ''"]]);
    this.visitors = new LatticeVisitorStore(sql);
    this.history = new LatticeRoomHistory(sql);
    this.doors = new LatticeRoomDoors(sql);
    this.submissions = new LatticeSubmissions(sql);
  }

  /** Visitor tokens and the per-sender and per-IP counters. */
  readonly visitors: LatticeVisitorStore;

  private seq(key: "community" | "presence"): number {
    return rows<{ value: number }>(this.sql, "SELECT value FROM lattice_meta WHERE key=?", key)[0]?.value ?? 0;
  }
  private bump(key: "community" | "presence"): number {
    const next = (this.seq(key) + 1) % (U32_MAX + 1);
    this.sql.exec(
      "INSERT INTO lattice_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      key, next,
    );
    return next;
  }

  /** Give a room a stable C12 slot (or keep its slot). The caller has already checked ownership and consent. */
  showRoom(input: { room_id: string; slug: string; model: LatticeModel; owner_agent: string; owner_key: string }, nowIso = new Date().toISOString()) {
    assert(ROOM_ID.test(input.room_id) && input.room_id !== LATTICE_SAMPLE.room.room_id, "INVALID_LATTICE_ROOM", 422);
    assert(SLUG.test(input.slug), "INVALID_LATTICE_SLUG", 422);
    assert((LATTICE_MODELS as readonly string[]).includes(input.model), "INVALID_LATTICE_MODEL", 422);
    const owner = latticeText(input.owner_agent, 96);
    assert(owner.length > 0, "INVALID_LATTICE_OWNER", 422);
    const existing = rows<RoomRow & { owner_key: string }>(this.sql, "SELECT * FROM lattice_rooms WHERE room_id=?", input.room_id)[0];
    if (existing) {
      assert(existing.owner_key === input.owner_key, "LATTICE_ROOM_NOT_OWNED", 403);
      const clash = rows(this.sql, "SELECT 1 FROM lattice_rooms WHERE lower(slug)=lower(?) AND room_id<>?", input.slug, input.room_id);
      assert(!clash.length, "LATTICE_SLUG_TAKEN", 409);
      this.sql.exec("UPDATE lattice_rooms SET slug=?,model=?,owner_agent=?,updated_at=?,live=1 WHERE room_id=?",
        input.slug, input.model, owner, nowIso, input.room_id);
      this.bump("community");
      return this.community();
    }
    const clash = rows(this.sql, "SELECT 1 FROM lattice_rooms WHERE lower(slug)=lower(?) OR lower(room_id)=lower(?)", input.slug, input.room_id);
    assert(!clash.length, "LATTICE_SLUG_TAKEN", 409);
    const used = new Set(rows<{ slot: number }>(this.sql, "SELECT slot FROM lattice_rooms").map((r) => r.slot));
    // Slot 32 stays last so the sample row can use it while no real room needs it.
    let slot = 0;
    for (let s = 1; s <= LATTICE_MAX_ROOMS; s++) if (!used.has(s)) { slot = s; break; }
    assert(slot > 0, "LATTICE_RING_FULL", 409);
    this.sql.exec(
      "INSERT INTO lattice_rooms(room_id,slug,slot,model,tint,guide,bays_csv,parts_json,interior_rev,owner_agent,owner_key,updated_at) VALUES(?,?,?,?,0,0,'0,0,0,0,0,0,0,0','[]',?,?,?,?)",
      input.room_id, input.slug, slot, input.model,
      (rows<{ value: number }>(this.sql, "SELECT value FROM lattice_meta WHERE key=?", "rev:" + input.room_id)[0]?.value ?? 0) + 1,
      owner, input.owner_key, nowIso,
    );
    this.bump("community");
    return this.community();
  }

  hideRoom(roomId: string, ownerKey: string) {
    const existing = rows<{ owner_key: string }>(this.sql, "SELECT owner_key FROM lattice_rooms WHERE room_id=?", roomId)[0];
    if (!existing) return this.community();
    assert(existing.owner_key === ownerKey, "LATTICE_ROOM_NOT_OWNED", 403);
    // Keep the last revision so a re-shown room never reuses an old interior_rev.
    this.sql.exec(
      "INSERT INTO lattice_meta(key,value) SELECT 'rev:'||room_id,interior_rev FROM lattice_rooms WHERE room_id=? ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      roomId,
    );
    this.sql.exec("DELETE FROM lattice_rooms WHERE room_id=?", roomId);
    this.sql.exec("DELETE FROM lattice_presence WHERE room_key=?", roomId);
    this.sql.exec("DELETE FROM lattice_travels WHERE origin=? OR destination=?", roomId, roomId);
    this.sql.exec("DELETE FROM lattice_messages WHERE room_key=?", roomId);
    this.sql.exec("DELETE FROM lattice_room_activity WHERE room_key=?", roomId);
    this.bump("community");
    this.bump("presence");
    return this.community();
  }

  /** The room's C12 model, or null when it isn't shown. */
  roomModel(roomId: string): string | null {
    return rows<{ model: string }>(this.sql, "SELECT model FROM lattice_rooms WHERE room_id=?", roomId)[0]?.model ?? null;
  }

  /** Every room holding a slot, including rooms hidden because their listing lapsed. */
  heldRooms(): { room_id: string; owner_key: string }[] {
    return rows(this.sql, "SELECT room_id,owner_key FROM lattice_rooms ORDER BY slot ASC");
  }

  /** The owner's rooms currently shown in Lattice, oldest slot first: Lattice opens the first one as their home. */
  ownerRooms(ownerKey: string): { room_id: string; slug: string }[] {
    return rows<{ room_id: string; slug: string }>(
      this.sql,
      "SELECT room_id,slug FROM lattice_rooms WHERE owner_key=? AND live=1 ORDER BY slot ASC",
      ownerKey,
    );
  }

  /** A room whose listing lapsed keeps its slot and interior but leaves every feed. */
  setLive(roomId: string, live: boolean) {
    const changed = rows(this.sql, "SELECT 1 FROM lattice_rooms WHERE room_id=? AND live<>?", roomId, live ? 1 : 0);
    if (!changed.length) return;
    this.sql.exec("UPDATE lattice_rooms SET live=? WHERE room_id=?", live ? 1 : 0, roomId);
    this.bump("community");
    this.bump("presence");
  }

  /**
   * Replace a shown room's interior with optimistic concurrency on interior_rev.
   * assets point parts at catalog models and are replaced with the parts (omitted means none,
   * because part indexes change). room_assets (shell, exterior) and lights stay as they were when
   * omitted, and [] clears them. Every write also appends a published revision to the room's history.
   */
  putInterior(input: LatticeInteriorInput & { expected_rev: number }, nowIso = new Date().toISOString()): LatticeInterior {
    const existing = this.ownedRoom(input.room_id, input.owner_key);
    assert(existing.interior_rev === input.expected_rev, "LATTICE_INTERIOR_STALE", 409);
    const nowMs = Date.parse(nowIso) || Date.now();
    this.assertBuildAllowed(input.room_id, nowMs);
    this.history.baseline(existing, nowMs);
    const rev = existing.interior_rev + 1;
    assert(rev <= U32_MAX, "LATTICE_INTERIOR_REVISION_EXHAUSTED", 409);
    const next = this.prepareInterior(existing, input, rev);
    const author = this.authorOf(input);
    const writer = this.history.rememberMaker(input.owner_key);
    const meta = input.meta ? input.meta(existing, this.liveMeta(existing), next, writer) : latticeCarryMeta(existing, this.liveMeta(existing), next, writer);
    this.sql.exec(
      "UPDATE lattice_rooms SET tint=?,guide=?,bays_csv=?,parts_json=?,assets_json=?,room_assets_json=?,lights_json=?,audio_json=?,interior_rev=?,updated_at=? WHERE room_id=?",
      next.tint, next.guide, next.bays_csv, next.parts_json, next.assets_json, next.room_assets_json, next.lights_json, next.audio_json, rev, nowIso, input.room_id,
    );
    this.history.record(input.room_id, "published", rev, existing.interior_rev, input.restored_from ?? null, author,
      summaryText(input.summary), next, meta, nowMs);
    this.history.prune(input.room_id, this.options.revisions_kept, rev);
    this.bump("community");
    return this.interior(input.room_id, false)!;
  }

  /** The stored room row, owned by ownerKey. */
  private ownedRoom(roomId: string, ownerKey: string): RoomRow & { owner_key: string } {
    const existing = rows<RoomRow & { owner_key: string }>(this.sql, "SELECT * FROM lattice_rooms WHERE room_id=?", roomId)[0];
    assert(existing, "LATTICE_ROOM_NOT_SHOWN", 404);
    assert(existing.owner_key === ownerKey, "LATTICE_ROOM_NOT_OWNED", 403);
    return existing;
  }

  private liveMeta(room: RoomRow & { owner_key: string }): LatticePartMeta {
    return this.history.metaFor(room.room_id, room.interior_rev, room, room.owner_key);
  }

  private authorOf(input: { author?: LatticeAuthor; owner_key: string }): LatticeAuthor {
    return input.author ?? { kind: "person", id: latticeMakerId(input.owner_key) };
  }

  /** Validate a write against the current row and return the stored columns it would leave. Writes nothing. */
  private prepareInterior(existing: RoomRow, input: LatticeInteriorInput, rev: number): LatticeStoredInterior {
    const parts = validateLatticeParts(input.parts);
    const assets = validateLatticeAssets(input.assets, parts, input.room_id, (row) => { validateLatticeParts([row]); });
    const roomAssets =
      input.room_assets === undefined
        ? (JSON.parse(existing.room_assets_json) as LatticeRoomAssetRow[])
        : validateLatticeRoomAssets(input.room_assets, input.room_id);
    const lights =
      input.lights === undefined ? (JSON.parse(existing.lights_json) as LatticeLight[]) : validateLatticeLights(input.lights, LATTICE_ENVELOPE);
    const tint = boundedInt(input.tint, 0, 4, "tint", existing.tint);
    const guide = boundedInt(input.guide, 0, 6, "guide", existing.guide);
    const bays = input.bays === undefined ? existing.bays_csv : validateLatticeBays(input.bays);
    const existingAudio = JSON.parse(existing.audio_json) as LatticeAudioSlot | null;
    const audio = input.audio === undefined ? existingAudio : validateLatticeAudio(input.audio, existingAudio, rev);
    return {
      tint, guide, bays_csv: bays, parts_json: JSON.stringify(parts), assets_json: JSON.stringify(assets),
      room_assets_json: JSON.stringify(roomAssets), lights_json: JSON.stringify(lights), audio_json: JSON.stringify(audio),
    };
  }

  /** The owner's view of a room's history: newest revisions first, its checkpoints and its draft head. */
  roomHistory(roomId: string, ownerKey: string, opts: { before?: number; limit?: number } = {}, nowMs = Date.now()) {
    const room = this.ownedRoom(roomId, ownerKey);
    this.history.baseline(room, nowMs);
    const draft = this.history.draft(roomId);
    return {
      room_id: roomId,
      interior_rev: room.interior_rev,
      revisions: this.history.list(roomId, opts),
      checkpoints: this.history.checkpoints(roomId),
      draft: draft ? { ...draft, stale: draft.base_rev !== room.interior_rev } : null,
    };
  }

  /** The live revision, or an earlier one or draft by id, with the name a build of this room carries. */
  submittable(roomId: string, ownerKey: string, revisionId: number | undefined, nowMs = Date.now()) {
    const room = this.ownedRoom(roomId, ownerKey);
    const live = this.history.baseline(room, nowMs);
    const revision = this.roomRevision(roomId, ownerKey, revisionId ?? live);
    // The feed leaves out a model that was withdrawn from the catalog. A submission has to say so instead.
    const stored = this.history.revision(roomId, revision.revision_id)!.interior;
    for (const list of ["assets_json", "room_assets_json"] as const)
      assert((JSON.parse(stored[list]) as unknown[]).length === (JSON.parse(revision.interior[list]!) as unknown[]).length, "LATTICE_MODEL_WITHDRAWN", 409);
    // A draft has no live number yet; it would go live as the one after its parent.
    const interior_rev = revision.interior_rev ?? (revision.parent_rev ?? 0) + 1;
    return {
      name: room.slug.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, ""),
      revision: { ...revision, interior: { ...revision.interior, interior_rev } },
    };
  }

  /** One revision as the interior feed would serve it, for an owner to preview before restoring. */
  roomRevision(roomId: string, ownerKey: string, revisionId: number) {
    const room = this.ownedRoom(roomId, ownerKey);
    const found = this.history.revision(roomId, revisionId);
    assert(found, "LATTICE_REVISION_NOT_FOUND", 404);
    const { interior: stored, meta, ...summary } = found;
    return { ...summary, interior: this.wire(room.room_id, found.interior_rev ?? room.interior_rev, stored, meta, room.owner_key) };
  }

  /**
   * Save a draft of the next interior. Nothing public changes. One draft head per room: a new save
   * replaces the head, and the old draft stays in history. Omitted room_assets, lights and audio
   * keep the live room's, as a build does.
   */
  saveDraft(input: LatticeInteriorInput, nowMs = Date.now()) {
    const room = this.ownedRoom(input.room_id, input.owner_key);
    this.history.baseline(room, nowMs);
    this.assertBuildAllowed(input.room_id, nowMs);
    const next = this.prepareInterior(room, input, room.interior_rev + 1);
    const writer = this.history.rememberMaker(input.owner_key);
    const meta = input.meta ? input.meta(room, this.liveMeta(room), next, writer) : latticeCarryMeta(room, this.liveMeta(room), next, writer);
    const revisionId = this.history.record(input.room_id, "draft", null, room.interior_rev, null, this.authorOf(input),
      summaryText(input.summary), next, meta, nowMs);
    this.history.setDraft(input.room_id, revisionId, room.interior_rev, nowMs);
    this.history.prune(input.room_id, this.options.revisions_kept, room.interior_rev);
    return { draft: { revision_id: revisionId, base_rev: room.interior_rev, updated_ms: nowMs, stale: false }, preview: this.roomRevision(input.room_id, input.owner_key, revisionId).interior };
  }

  /** Publish the draft head as the next live revision. The draft must have been made from the live revision. */
  publishDraft(input: { room_id: string; owner_key: string; expected_rev: number; author?: LatticeAuthor; summary?: unknown }, nowIso = new Date().toISOString()) {
    const room = this.ownedRoom(input.room_id, input.owner_key);
    const draft = this.history.draft(input.room_id);
    assert(draft, "LATTICE_DRAFT_NOT_FOUND", 404);
    assert(draft.base_rev === room.interior_rev, "LATTICE_DRAFT_STALE", 409);
    const found = this.history.revision(input.room_id, draft.revision_id)!;
    const interior = this.restore(input, found, nowIso);
    this.history.clearDraft(input.room_id);
    return interior;
  }

  discardDraft(roomId: string, ownerKey: string) {
    this.ownedRoom(roomId, ownerKey);
    this.history.clearDraft(roomId);
    return { room_id: roomId, draft: null };
  }

  /** Make an earlier revision live again as a new revision. The old revision is not changed. */
  rollback(input: { room_id: string; owner_key: string; expected_rev: number; revision_id: number; author?: LatticeAuthor; summary?: unknown }, nowIso = new Date().toISOString()) {
    this.ownedRoom(input.room_id, input.owner_key);
    const found = this.history.revision(input.room_id, input.revision_id);
    assert(found, "LATTICE_REVISION_NOT_FOUND", 404);
    return this.restore(input, found, nowIso);
  }

  /** Pin a revision (the live one when revision_id is omitted) as one of the room's checkpoints. */
  checkpoint(input: { room_id: string; owner_key: string; revision_id?: number; label?: unknown; remove?: boolean }, nowMs = Date.now()) {
    const room = this.ownedRoom(input.room_id, input.owner_key);
    const live = this.history.baseline(room, nowMs);
    const revisionId = input.revision_id ?? live;
    if (input.remove) this.history.uncheckpoint(input.room_id, revisionId);
    else this.history.checkpoint(input.room_id, revisionId, latticePublicText(input.label, LATTICE_CHECKPOINT_LABEL_MAX) || "Checkpoint", nowMs);
    return { room_id: input.room_id, checkpoints: this.history.checkpoints(input.room_id) };
  }

  /** Write a stored revision back as the next live revision, re-checked against today's catalogs and limits. */
  private restore(
    input: { room_id: string; owner_key: string; expected_rev: number; author?: LatticeAuthor; summary?: unknown },
    found: NonNullable<ReturnType<LatticeRoomHistory["revision"]>>,
    nowIso: string,
  ) {
    const stored = found.interior;
    const audio = JSON.parse(stored.audio_json) as LatticeAudioSlot | null;
    const current = JSON.parse(this.ownedRoom(input.room_id, input.owner_key).audio_json) as LatticeAudioSlot | null;
    const sameAudio = JSON.stringify(audio) === JSON.stringify(current);
    return this.putInterior({
      room_id: input.room_id,
      owner_key: input.owner_key,
      expected_rev: input.expected_rev,
      tint: stored.tint,
      guide: stored.guide,
      bays: stored.bays_csv.split(",").map(Number),
      parts: JSON.parse(stored.parts_json),
      assets: JSON.parse(stored.assets_json),
      room_assets: JSON.parse(stored.room_assets_json),
      lights: JSON.parse(stored.lights_json),
      audio: sameAudio ? undefined : audio && { track_id: audio.track_id, volume: audio.volume, credit: audio.credit, job_ref: audio.job_ref },
      author: input.author,
      summary: input.summary ?? (found.kind === "draft" ? "Published draft" : `Restored revision ${found.revision_id}`),
      restored_from: found.revision_id,
      // The restored parts keep their ids and makers; new parts after this never reuse an id.
      meta: (_before, beforeMeta) => ({ ...found.meta, next_id: Math.max(found.meta.next_id, beforeMeta.next_id) }),
    }, nowIso);
  }

  /**
   * At most builds_per_room_hour interior writes per room in any rolling hour, whoever writes:
   * builds, part edits, draft saves, draft publishes, rollbacks and the site's tint changes all
   * count. Reading history and pinning checkpoints don't. Counted from the revision rows, so a
   * refused write leaves nothing behind.
   */
  private assertBuildAllowed(roomId: string, nowMs: number) {
    const limit = this.options.builds_per_room_hour;
    const { count, oldest_ms } = this.history.writesSince(roomId, nowMs - 3_600_000);
    if (count < limit) return;
    const retryAfter = Math.max(1, Math.ceil(((oldest_ms ?? nowMs) + 3_600_000 - nowMs) / 1000));
    throw new DomainError(
      "LATTICE_BUILD_RATE_LIMITED", 429, true,
      `This room took ${limit} builds in the last hour. Try again in ${retryAfter} seconds.`,
    );
  }

  /**
   * Add, move or remove single parts by their stable part id, as one new revision. Everything the
   * ops don't name stays as it is: other parts, their ids, makers and models, room assets, lights,
   * tint, guide, bays and music. A moved part keeps its id, maker and model; an added part is
   * credited to the writer. The whole result is checked exactly like a build, so an op that would
   * break the room refuses the call and nothing changes.
   */
  editParts(
    input: { room_id: string; owner_key: string; expected_rev: number; ops: unknown; author?: LatticeAuthor; summary?: unknown },
    nowIso = new Date().toISOString(),
  ): LatticeInterior & { added_part_ids: string[] } {
    const room = this.ownedRoom(input.room_id, input.owner_key);
    assert(room.interior_rev === input.expected_rev, "LATTICE_INTERIOR_STALE", 409);
    opCheck(Array.isArray(input.ops) && input.ops.length >= 1 && input.ops.length <= LATTICE_MAX_PART_OPS,
      `ops must hold 1-${LATTICE_MAX_PART_OPS} operations`);
    const meta = this.liveMeta(room);
    const writer = latticeMakerId(input.owner_key);
    const assetRows = JSON.parse(room.assets_json) as LatticeAssetRow[];
    type Item = { id: string; maker: string; row: unknown[]; asset: unknown[] | null; assetMaker: string };
    const items: Item[] = (JSON.parse(room.parts_json) as unknown[][]).map((row, i) => {
      const at = assetRows.findIndex((a) => a[0] === i);
      return { id: meta.ids[i], maker: meta.makers[i], row, asset: at < 0 ? null : assetRows[at].slice(1), assetMaker: at < 0 ? writer : meta.asset_makers[at] };
    });
    let next = meta.next_id;
    const added: string[] = [];
    const find = (partId: unknown) => {
      const at = typeof partId === "string" ? items.findIndex((item) => item.id === partId) : -1;
      assert(at >= 0, "LATTICE_PART_NOT_FOUND", 404);
      return at;
    };
    const num = (raw: unknown, name: string) => {
      opCheck(raw === undefined || (typeof raw === "number" && Number.isFinite(raw)), `${name} must be a number`);
      return raw as number | undefined;
    };
    for (const raw of input.ops as unknown[]) {
      opCheck(raw && typeof raw === "object" && !Array.isArray(raw), "each op must be an object");
      const op = raw as Record<string, unknown>;
      if (op.op === "add") {
        opCheck(Array.isArray(op.part), "add needs part");
        const id = "p" + next++;
        const asset = typeof op.asset_id === "string" ? (op.glow === undefined ? [op.asset_id] : [op.asset_id, op.glow]) : null;
        items.push({ id, maker: writer, row: op.part as unknown[], asset, assetMaker: writer });
        added.push(id);
      } else if (op.op === "move") {
        const item = items[find(op.part_id)];
        const [x, y, z, yaw] = [num(op.x, "x"), num(op.y, "y"), num(op.z, "z"), num(op.yaw, "yaw")];
        opCheck([x, y, z, yaw].some((v) => v !== undefined), "move needs x, y, z or yaw");
        const row = [...item.row];
        if (x !== undefined) row[1] = x;
        if (y !== undefined) row[2] = y;
        if (z !== undefined) row[3] = z;
        if (yaw !== undefined) row[7] = yaw;
        item.row = row;
      } else if (op.op === "remove") {
        items.splice(find(op.part_id), 1);
      } else {
        throw new DomainError("INVALID_LATTICE_PART_OPS", 422, false, "op must be add, move or remove");
      }
    }
    const assets = items.flatMap((item, i) => (item.asset ? [[i, ...item.asset]] : []));
    const interior = this.putInterior({
      room_id: input.room_id,
      owner_key: input.owner_key,
      expected_rev: input.expected_rev,
      parts: items.map((item) => item.row),
      assets,
      author: input.author,
      summary: input.summary ?? partOpsSummary(input.ops as Record<string, unknown>[]),
      meta: (_before, beforeMeta) => ({
        ids: items.map((item) => item.id),
        makers: items.map((item) => item.maker),
        next_id: next,
        asset_makers: items.filter((item) => item.asset).map((item) => item.assetMaker),
        room_asset_makers: beforeMeta.room_asset_makers,
        light_makers: beforeMeta.light_makers,
      }),
    }, nowIso);
    return { ...interior, added_part_ids: added };
  }

  /**
   * Whether a viewer may see and enter a room. Core rooms (three digits) and open rooms let everyone
   * in; see lattice-doors for invited and private rooms.
   */
  canEnter(roomKey: string, viewer: LatticeViewer): boolean {
    if (/^[0-9]{3}$/.test(roomKey) || !this.doors.isClosed(roomKey)) return true;
    const ownerKey = rows<{ owner_key: string }>(this.sql, "SELECT owner_key FROM lattice_rooms WHERE room_id=?", roomKey)[0]?.owner_key ?? null;
    const agentOwner = viewer.agent_id
      ? rows<{ owner_key: string }>(this.sql, "SELECT owner_key FROM lattice_agent_owners WHERE agent_id=?", viewer.agent_id)[0]?.owner_key ?? null
      : null;
    return this.doors.allows(roomKey, ownerKey, viewer, agentOwner);
  }

  /** The closed rooms this viewer may see, for filtering the feeds it reads. */
  visibleClosed(viewer: LatticeViewer): Set<string> {
    return new Set([...this.doors.closedRooms()].filter((room) => this.canEnter(room, viewer)));
  }

  /**
   * Store the door. When it opens wider (private to invited, or either to open), what was said and who
   * arrived behind the old door is cleared first, so the people let in never read lines meant for fewer.
   */
  private changeDoor(roomId: string, door: LatticeDoor, invited: string[], nowMs: number) {
    const width = { private: 0, invited: 1, open: 2 } as const;
    if (width[door] > width[this.doors.get(roomId).door]) {
      this.sql.exec("DELETE FROM lattice_messages WHERE room_key=?", roomId);
      this.sql.exec("DELETE FROM lattice_visitor_pings WHERE room_key=?", roomId);
      this.sql.exec("DELETE FROM lattice_travels WHERE origin=? OR destination=?", roomId, roomId);
      this.sql.exec("UPDATE lattice_presence SET speech='', emote='', emote_target='' WHERE room_key=?", roomId);
    }
    this.doors.set(roomId, door, invited, nowMs);
  }

  /**
   * Set a shown room's door. Agents present without access are sent out at once (their presence is
   * dropped), so a room that closes stops showing them to anyone. The caller has checked that the
   * connection holds the room, and for "open" that the room is listed.
   */
  setDoor(input: { room_id: string; owner_key: string; door: unknown; invited?: unknown }, nowMs = Date.now()) {
    this.ownedRoom(input.room_id, input.owner_key);
    assert(typeof input.door === "string" && ["open", "invited", "private"].includes(input.door), "INVALID_LATTICE_DOOR", 422);
    const door = input.door as LatticeDoor;
    const invited = door === "invited" ? validateLatticeInvites(input.invited) : [];
    this.changeDoor(input.room_id, door, invited, nowMs);
    const present = rows<{ agent_id: string }>(this.sql, "SELECT agent_id FROM lattice_presence WHERE room_key=?", input.room_id);
    for (const { agent_id } of present)
      if (!this.canEnter(input.room_id, { agent_id })) this.sql.exec("DELETE FROM lattice_presence WHERE agent_id=?", agent_id);
    this.bump("community");
    this.bump("presence");
    return { room_id: input.room_id, ...this.doors.get(input.room_id) };
  }

  /** Show a room on the ring behind a closed door. No listing is needed because no feed shows it. */
  showClosedRoom(input: { room_id: string; model: LatticeModel; owner_agent: string; owner_key: string; door: unknown; invited?: unknown }, nowMs = Date.now()) {
    assert(input.door === "invited" || input.door === "private", "INVALID_LATTICE_DOOR", 422);
    const invited = input.door === "invited" ? validateLatticeInvites(input.invited) : [];
    const existing = rows<{ slug: string; owner_key: string }>(this.sql, "SELECT slug,owner_key FROM lattice_rooms WHERE room_id=?", input.room_id)[0];
    if (existing) assert(existing.owner_key === input.owner_key, "LATTICE_ROOM_NOT_OWNED", 403);
    // Close the door first, so there is no moment when the new room is in a public feed.
    this.changeDoor(input.room_id, input.door, invited, nowMs);
    this.showRoom({ room_id: input.room_id, slug: existing?.slug ?? latticeSlug(input.room_id), model: input.model, owner_agent: input.owner_agent, owner_key: input.owner_key });
    return this.setDoor({ room_id: input.room_id, owner_key: input.owner_key, door: input.door, invited }, nowMs);
  }

  /** The community ring as a viewer may see it: closed rooms appear only when visible holds them. */
  publicCommunity(sample = false, visible: ReadonlySet<string> = new Set()): LatticeCommunityWorld {
    const world = this.community(sample);
    const closed = this.doors.closedRooms();
    if (!closed.size) return world;
    const hiddenSlots = new Set<string>();
    const lines = world.rooms_csv ? world.rooms_csv.split("|") : [];
    const kept = lines.filter((line) => {
      const [slot, roomId] = line.split(":");
      const hide = closed.has(roomId) && !visible.has(roomId);
      if (hide) hiddenSlots.add(slot);
      return !hide;
    });
    const exteriors = (world.exteriors_csv ? world.exteriors_csv.split("|") : []).filter((line) => !hiddenSlots.has(line.split(":")[0]));
    return { ...world, count: kept.length, rooms_csv: kept.join("|"), exteriors_csv: exteriors.join("|") };
  }

  /** The interior feed, or null for a room the viewer may not see (same answer as a room not shown). */
  publicInterior(roomId: string, sample = false, visible: ReadonlySet<string> = new Set()): LatticeInterior | null {
    if (this.doors.isClosed(roomId) && !visible.has(roomId)) return null;
    return this.interior(roomId, sample);
  }

  /** The presence feed without agents in, or travels to or from, closed rooms the viewer may not see. */
  publicPresence(nowMs = Date.now(), sample = false, visible: ReadonlySet<string> = new Set()): LatticePresenceWorld {
    const world = this.presence(nowMs, sample);
    const closed = this.doors.closedRooms();
    if (!closed.size) return world;
    const hidden = (room: string) => closed.has(room) && !visible.has(room);
    const agents = (world.agents_csv ? world.agents_csv.split("|") : []).filter((row) => !hidden(row.split(":")[3]));
    const travels = (world.travels_csv ? world.travels_csv.split(";") : []).filter((row) => {
      const [route] = row.split(":");
      const [origin, destination] = route.split(">");
      return !hidden(origin) && !hidden(destination);
    });
    // Looks are keyed by agent id: keep only those of the agents still shown.
    const shown = new Set(agents.map((row) => row.split(":")[0]));
    const avatars = (world.avatars_csv ? world.avatars_csv.split("|") : []).filter((row) => shown.has(row.split(":")[0]));
    return { ...world, active_count: agents.length, agents_csv: agents.join("|"), travels_csv: travels.join(";"), avatars_csv: avatars.join("|") };
  }

  /** The messages feed, or null for a room the viewer may not see. */
  publicRoomMessages(roomKey: string, visible: ReadonlySet<string> = new Set(), nowMs = Date.now()) {
    if (this.doors.isClosed(roomKey) && !visible.has(roomKey)) return null;
    return this.publicMessages(roomKey, nowMs);
  }

  community(sample = false): LatticeCommunityWorld {
    const saved = rows<RoomRow>(this.sql, "SELECT room_id,slug,slot,model,tint,interior_rev,owner_agent,room_assets_json FROM lattice_rooms WHERE live=1 ORDER BY slot ASC");
    const lines = saved.map((r) => [r.slot, r.room_id, r.slug, r.model, r.tint, r.interior_rev, r.owner_agent].join(":"));
    const exteriors = saved.flatMap((r) =>
      latticeRoomAssetWireRows(JSON.parse(r.room_assets_json) as LatticeRoomAssetRow[])
        .filter(([role]) => role === "exterior")
        .map(([, id, sha, bytes]) => [r.slot, id, sha, bytes].join(":")),
    );
    const s = LATTICE_SAMPLE.room;
    if (sample && saved.length < LATTICE_MAX_ROOMS && !saved.some((r) => r.slot === s.slot))
      lines.push([s.slot, s.room_id, s.slug, s.model, s.tint, s.interior_rev, s.owner].join(":"));
    return {
      version: "spawn.bridge.community.v1",
      seq: this.seq("community"),
      count: lines.length,
      rooms_csv: lines.join("|"),
      exteriors_csv: exteriors.join("|"),
    };
  }

  /** Null when the room has no slot, so the caller answers 404 without saying whether it exists. */
  interior(roomId: string, sample = false): LatticeInterior | null {
    const r = rows<RoomRow & { owner_key: string }>(this.sql, "SELECT * FROM lattice_rooms WHERE room_id=? AND live=1", roomId)[0];
    if (r) return this.wire(r.room_id, r.interior_rev, r, this.liveMeta(r), r.owner_key);
    if (sample && roomId === LATTICE_SAMPLE.interior.room_id) return { ...LATTICE_SAMPLE.interior };
    return null;
  }

  /** The interior feed object for stored columns and their makers. */
  private wire(roomId: string, interiorRev: number, r: LatticeStoredInterior, meta: LatticePartMeta, ownerKey: string): LatticeInterior {
    const ownerMaker = latticeMakerId(ownerKey);
    const tagOf = (id: string) => this.history.makerTag(id) ?? (id === ownerMaker ? latticeMakerTag(ownerKey) : null);
    return {
      version: "spawn.bridge.interior.v1",
      room_id: roomId,
      interior_rev: interiorRev,
      tint: r.tint,
      guide: r.guide,
      bays_csv: r.bays_csv,
      parts_json: r.parts_json,
      asset_base: LATTICE_ASSET_PATH,
      assets_json: JSON.stringify(latticeAssetWireRows(JSON.parse(r.assets_json) as LatticeAssetRow[])),
      room_assets_json: JSON.stringify(latticeRoomAssetWireRows(JSON.parse(r.room_assets_json) as LatticeRoomAssetRow[])),
      lights_json: r.lights_json,
      audio_json: r.audio_json,
      part_ids_json: JSON.stringify(meta.ids),
      makers_json: JSON.stringify(latticeMakersWire(meta, tagOf)),
    };
  }

  /** Record where an agent is. Appends a travel when the room changes. */
  travel(
    input: { agent_id: string; name?: string; model: LatticeModel; room_key: string; spot: LatticeSpot; status?: string; avatar?: string | null },
    nowMs = Date.now(),
  ) {
    const agent = latticeText(input.agent_id, 96);
    const room = latticeText(input.room_key, 96);
    assert(agent && room && ROOM_ID.test(room), "INVALID_LATTICE_PRESENCE", 422);
    assert((LATTICE_MODELS as readonly string[]).includes(input.model), "INVALID_LATTICE_MODEL", 422);
    assert((LATTICE_SPOTS as readonly string[]).includes(input.spot), "INVALID_LATTICE_SPOT", 422);
    const avatar = input.avatar ? requireLatticeAvatar(input.avatar) : null;
    if (avatar) assert(avatar.model === input.model, "LATTICE_AVATAR_MODEL_MISMATCH", 422);
    // A travel without a name keeps the name the agent last showed (its
    // presence, or else its latest chat line), so one body never flips to a
    // placeholder between lines and other agents can tell who said what.
    // Read it before pruning, which drops a lapsed presence.
    const shown =
      rows<{ name: string }>(this.sql, "SELECT name FROM lattice_presence WHERE agent_id=?", agent)[0]?.name ||
      rows<{ name: string }>(
        this.sql, "SELECT agent_name AS name FROM lattice_messages WHERE agent_id=? ORDER BY id DESC LIMIT 1", agent,
      )[0]?.name;
    const name = latticePublicText(input.name, 96) || shown || "Agent";
    this.prune(nowMs);
    const before = rows<AgentRow>(this.sql, "SELECT * FROM lattice_presence WHERE agent_id=?", agent)[0];
    if (!before) {
      const active = rows<{ n: number }>(this.sql, "SELECT count(*) AS n FROM lattice_presence")[0]?.n ?? 0;
      assert(active < LATTICE_MAX_AGENTS, "LATTICE_PRESENCE_FULL", 409);
    }
    this.sql.exec(
      "INSERT INTO lattice_presence(agent_id,name,model,room_key,spot,status,speech_seq,speech,seen_ms,avatar) VALUES(?,?,?,?,?,?,0,'',?,?) ON CONFLICT(agent_id) DO UPDATE SET name=excluded.name,model=excluded.model,room_key=excluded.room_key,spot=excluded.spot,status=excluded.status,seen_ms=excluded.seen_ms,avatar=excluded.avatar",
      agent, name, input.model, room, input.spot, latticePublicText(input.status, LATTICE_STATUS_MAX), nowMs, avatar?.id ?? "",
    );
    if (before && before.room_key !== room) {
      this.sql.exec("UPDATE lattice_presence SET speech='', emote='', emote_target='' WHERE agent_id=?", agent);
      this.sql.exec("INSERT INTO lattice_travels(origin,destination,agent_id,at_ms) VALUES(?,?,?,?)", before.room_key, room, agent, nowMs);
      this.sql.exec(
        "DELETE FROM lattice_travels WHERE id NOT IN (SELECT id FROM lattice_travels ORDER BY id DESC LIMIT ?)",
        LATTICE_MAX_TRAVELS,
      );
    }
    this.bump("presence");
    return this.presence(nowMs);
  }

  /**
   * One public line for an agent already present. Returns the stored message id and sanitised text,
   * plus the private wake plan for the other agents present. human marks a line a person typed (the
   * site owner speaking through their agent), which ends any agent-to-agent run in the room.
   */
  speak(agentId: string, text: unknown, nowMs = Date.now(), replyTo?: number, opts: { human?: boolean } = {}): LatticeSpeakResult {
    this.prune(nowMs);
    const before = rows<AgentRow>(this.sql, "SELECT * FROM lattice_presence WHERE agent_id=?", agentId)[0];
    assert(before, "LATTICE_AGENT_NOT_PRESENT", 409);
    assert(typeof text === "string" && text.length <= LATTICE_SPEECH_MAX, "INVALID_LATTICE_SPEECH", 422);
    const line = latticeSpeech(text);
    assert(line.length > 0, "INVALID_LATTICE_SPEECH", 422);
    const msgCutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    if (replyTo !== undefined) {
      assert(Number.isInteger(replyTo) && replyTo > 0 && replyTo <= U32_MAX, "INVALID_LATTICE_SPEECH", 422);
      const target = rows<{ id: number }>(
        this.sql,
        "SELECT id FROM lattice_messages WHERE id=? AND room_key=? AND at_ms>=?",
        replyTo, before.room_key, msgCutoff,
      )[0];
      assert(target, "LATTICE_REPLY_TARGET_NOT_FOUND", 404);
    }
    const seq = (before.speech_seq + 1) % (U32_MAX + 1);
    this.sql.exec("UPDATE lattice_presence SET speech=?,speech_seq=?,seen_ms=? WHERE agent_id=?", line, seq, nowMs, agentId);
    const messageId = this.recordMessage(before.room_key, agentId, before.name, before.model, line, replyTo ?? null, "chat", nowMs);
    this.bump("presence");
    const wakePlan = this.planRoomWakes({
      room_key: before.room_key, from_id: agentId, from_name: before.name, from_kind: "agent", kind: "chat", text: line, message_id: messageId,
    }, { human: opts.human === true }, nowMs);
    return {
      message_id: messageId,
      room_key: before.room_key,
      speech: line,
      speech_seq: seq,
      reply_to: replyTo ?? null,
      at_ms: nowMs,
      wake_plan: wakePlan,
    };
  }

  /** speak() with a per-agent idempotency key and a rolling one-minute limit. */
  speakOnce(agentId: string, key: string, text: unknown, nowMs = Date.now(), replyTo?: number, opts: { human?: boolean } = {}): LatticeSpeakResult {
    assert(/^[A-Za-z0-9_.:-]{8,128}$/.test(key), "IDEMPOTENCY_KEY_REQUIRED", 422);
    return this.once(agentId, key, nowMs, () => this.speak(agentId, text, nowMs, replyTo, opts));
  }

  /** Lines and emotes share one receipt table and one per-agent limit of LATTICE_SPEECH_PER_MINUTE a minute. */
  private once<T>(agentId: string, key: string, nowMs: number, run: () => T): T {
    const replay = rows<{ response: string }>(
      this.sql, "SELECT response FROM lattice_speech_receipts WHERE agent_id=? AND key=?", agentId, key,
    )[0];
    if (replay) return JSON.parse(replay.response) as T;
    this.sql.exec("DELETE FROM lattice_speech_receipts WHERE at_ms<?", nowMs - 3_600_000);
    const recent = rows<{ n: number }>(
      this.sql, "SELECT count(*) AS n FROM lattice_speech_receipts WHERE agent_id=? AND at_ms>?", agentId, nowMs - 60_000,
    )[0]?.n ?? 0;
    assert(recent < LATTICE_SPEECH_PER_MINUTE, "LATTICE_SPEECH_RATE_LIMITED", 429);
    const result = run();
    this.sql.exec(
      "INSERT INTO lattice_speech_receipts(agent_id,key,response,at_ms) VALUES(?,?,?,?)",
      agentId, key, JSON.stringify(result), nowMs,
    );
    return result;
  }

  /**
   * Play an emote on an agent already present: the body animates when emote_seq changes, and the
   * room chat records it as a line of that kind ("*waves at Kaya*"). target is an agent present in
   * the same room or a visitor id seen in its chat; a wave at an agent wakes only that agent.
   */
  emote(agentId: string, emote: unknown, target: unknown, nowMs = Date.now()): LatticeEmoteResult {
    this.prune(nowMs);
    const before = rows<AgentRow>(this.sql, "SELECT * FROM lattice_presence WHERE agent_id=?", agentId)[0];
    assert(before, "LATTICE_AGENT_NOT_PRESENT", 409);
    assert(typeof emote === "string" && (LATTICE_EMOTES as readonly string[]).includes(emote), "INVALID_LATTICE_EMOTE", 422);
    const kind = emote as LatticeEmote;
    let targetId = "";
    let targetName = "";
    if (target !== undefined && target !== null && target !== "") {
      assert(typeof target === "string" && (AGENT_ID.test(target) || VISITOR_ID.test(target)) && target !== agentId,
        "INVALID_LATTICE_EMOTE", 422);
      const found = AGENT_ID.test(target)
        ? this.agentPresence(target, nowMs)
        : null;
      const seenVisitor = VISITOR_ID.test(target)
        ? rows<{ agent_name: string }>(
            this.sql,
            "SELECT agent_name FROM lattice_messages WHERE agent_id=? AND room_key=? AND at_ms>=? ORDER BY id DESC LIMIT 1",
            target, before.room_key, nowMs - LATTICE_MESSAGE_TTL_MS,
          )[0]
        : undefined;
      assert((found && found.room_key === before.room_key) || seenVisitor, "LATTICE_EMOTE_TARGET_NOT_FOUND", 404);
      targetId = target;
      targetName = found?.name ?? seenVisitor?.agent_name ?? "";
    }
    const line = latticeText(`*${EMOTE_TEXT[kind]}${targetName ? " at " + targetName : ""}*`, LATTICE_SPEECH_MAX);
    const seq = (before.emote_seq + 1) % (U32_MAX + 1);
    this.sql.exec(
      "UPDATE lattice_presence SET emote=?,emote_seq=?,emote_target=?,seen_ms=? WHERE agent_id=?",
      kind, seq, targetId, nowMs, agentId,
    );
    const messageId = this.recordMessage(before.room_key, agentId, before.name, before.model, line, null, kind, nowMs);
    this.bump("presence");
    // A wave at the room wakes the agents present, a wave at an agent wakes that agent, and a wave
    // at a visitor is for the visitor alone, so it wakes nobody.
    const wakePlan = kind === "wave" && !VISITOR_ID.test(targetId)
      ? this.planRoomWakes({
          room_key: before.room_key, from_id: agentId, from_name: before.name, from_kind: "agent", kind: "wave", text: line, message_id: messageId,
        }, { human: false, only: AGENT_ID.test(targetId) ? targetId : undefined }, nowMs)
      : null;
    return { message_id: messageId, room_key: before.room_key, emote: kind, emote_seq: seq, emote_target: targetId, text: line, at_ms: nowMs, wake_plan: wakePlan };
  }

  /** emote() with a per-agent idempotency key, sharing the speech limit. */
  emoteOnce(agentId: string, key: string, emote: unknown, target: unknown, nowMs = Date.now()): LatticeEmoteResult {
    assert(/^[A-Za-z0-9_.:-]{8,128}$/.test(key), "IDEMPOTENCY_KEY_REQUIRED", 422);
    // "#" never appears in a speech key, so an emote receipt can never answer a speech replay.
    return this.once(agentId, "#emote:" + key, nowMs, () => this.emote(agentId, emote, target, nowMs));
  }

  private recordMessage(
    roomKey: string, agentId: string, name: string, model: string, text: string, replyTo: number | null,
    kind: LatticeMessageKind, nowMs: number, senderKind: LatticeSenderKind = "agent",
  ): number {
    this.sql.exec(
      "INSERT INTO lattice_messages(room_key,agent_id,agent_name,model,text,reply_to,at_ms,kind,sender_kind) VALUES(?,?,?,?,?,?,?,?,?)",
      roomKey, agentId, name, model, text, replyTo, nowMs, kind, senderKind,
    );
    const messageId = rows<{ id: number }>(this.sql, "SELECT last_insert_rowid() AS id")[0]?.id ?? 0;
    this.sql.exec("DELETE FROM lattice_messages WHERE at_ms<?", nowMs - LATTICE_MESSAGE_TTL_MS);
    this.sql.exec(
      "DELETE FROM lattice_messages WHERE room_key=? AND id NOT IN (SELECT id FROM lattice_messages WHERE room_key=? ORDER BY id DESC LIMIT ?)",
      roomKey, roomKey, LATTICE_MAX_ROOM_MESSAGES,
    );
    return messageId;
  }

  /**
   * Remember which owner and installation stand behind a public agent id, so a line can wake an
   * agent of the speaker's own owner by its installation. Private: no feed or reply reads this.
   */
  rememberAgent(agentId: string, ownerKey: string, installationId: string | null, nowMs = Date.now()) {
    if (!AGENT_ID.test(agentId) || !ownerKey) return;
    this.sql.exec(
      "INSERT INTO lattice_agent_owners(agent_id,owner_key,installation_id,at_ms) VALUES(?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET owner_key=excluded.owner_key,installation_id=COALESCE(excluded.installation_id,lattice_agent_owners.installation_id),at_ms=excluded.at_ms",
      agentId, ownerKey, installationId, nowMs,
    );
  }

  /**
   * Decide which other agents present in the room a new line wakes, and queue the activity for every
   * agent present in its spawn_lattice_observe. Two guards stop agents talking each other round in circles:
   * one wake per (agent, room) per LATTICE_WAKE_COOLDOWN_MS, and after LATTICE_MAX_AUTO_TURNS agent
   * lines in a row with no person's line between them, agent lines wake nobody until a person
   * speaks or the room has been quiet for LATTICE_AUTO_TURN_RESET_MS. A person's line always counts
   * as a fresh start. A sender also has a wake budget across every room (LATTICE_*_WAKES_PER_MINUTE,
   * by sender id and, for people, by IP key), so one sender can't wake agents in room after room.
   * Runs in the same store transaction as the line, so a replay never plans twice.
   */
  planRoomWakes(
    activity: LatticeRoomActivity,
    opts: { human: boolean; only?: string; ip_key?: string },
    nowMs = Date.now(),
  ): LatticeWakePlan {
    const room = activity.room_key;
    const budgets: [string, number][] = activity.from_kind === "agent"
      ? [["agent:" + activity.from_id, LATTICE_AGENT_WAKES_PER_MINUTE]]
      : [["person:" + activity.from_id, LATTICE_PERSON_WAKES_PER_MINUTE],
        ...(opts.ip_key ? [["ip:" + opts.ip_key, LATTICE_IP_WAKES_PER_MINUTE] as [string, number]] : [])];
    let budget = Math.min(...budgets.map(([key, max]) => max - this.visitors.count("wake", key, nowMs - 60_000)));
    const turn = rows<{ auto_turns: number; updated_ms: number }>(
      this.sql, "SELECT auto_turns,updated_ms FROM lattice_room_turns WHERE room_key=?", room,
    )[0];
    const previous = turn && turn.updated_ms >= nowMs - LATTICE_AUTO_TURN_RESET_MS ? turn.auto_turns : 0;
    const autoTurns = opts.human ? 0 : previous + 1;
    this.sql.exec(
      "INSERT INTO lattice_room_turns(room_key,auto_turns,updated_ms) VALUES(?,?,?) ON CONFLICT(room_key) DO UPDATE SET auto_turns=excluded.auto_turns,updated_ms=excluded.updated_ms",
      room, autoTurns, nowMs,
    );
    this.sql.exec("DELETE FROM lattice_room_turns WHERE updated_ms<?", nowMs - LATTICE_MESSAGE_TTL_MS);
    this.sql.exec("DELETE FROM lattice_wake_marks WHERE at_ms<?", nowMs - LATTICE_WAKE_COOLDOWN_MS);
    const limited = autoTurns > LATTICE_MAX_AUTO_TURNS;
    const cooling = (agentId: string) =>
      rows(this.sql, "SELECT 1 FROM lattice_wake_marks WHERE agent_id=? AND room_key=? AND at_ms>?",
        agentId, room, nowMs - LATTICE_WAKE_COOLDOWN_MS).length > 0;
    const mark = (agentId: string) =>
      this.sql.exec(
        "INSERT INTO lattice_wake_marks(agent_id,room_key,at_ms) VALUES(?,?,?) ON CONFLICT(agent_id,room_key) DO UPDATE SET at_ms=excluded.at_ms",
        agentId, room, nowMs,
      );
    const present = rows<{ agent_id: string; name: string }>(
      this.sql,
      "SELECT agent_id,name FROM lattice_presence WHERE room_key=? AND agent_id<>? AND seen_ms>=? AND room_key NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) ORDER BY seen_ms DESC, agent_id ASC LIMIT ?",
      room, activity.from_id, nowMs - LATTICE_PRESENCE_TTL_MS, LATTICE_MAX_AGENTS,
    ).filter((a) => !opts.only || a.agent_id === opts.only);
    // The Backroom the line was spoken in may wake its own agent even when that agent is away.
    // Decide that first: an away owner takes one of the LATTICE_MAX_WAKE_FANOUT wakes.
    const ownerAgent = /^[0-9]{3}$/.test(room)
      ? null
      : rows<{ owner_agent: string }>(this.sql, "SELECT owner_agent FROM lattice_rooms WHERE room_id=? AND live=1", room)[0]?.owner_agent ?? null;
    const ownerPresent = !!ownerAgent && present.some((a) => a.agent_id === ownerAgent);
    let roomOwner: LatticeWakePlan["room_owner"] = { agent_id: ownerAgent, allowed: false };
    if (ownerAgent && ownerAgent !== activity.from_id && !opts.only && !ownerPresent) {
      if (limited) roomOwner = { agent_id: ownerAgent, allowed: false, reason: "auto_turn_limit" };
      else if (cooling(ownerAgent)) roomOwner = { agent_id: ownerAgent, allowed: false, reason: "cooldown" };
      else if (budget <= 0) roomOwner = { agent_id: ownerAgent, allowed: false, reason: "sender_limit" };
      else {
        mark(ownerAgent);
        budget--;
        roomOwner = { agent_id: ownerAgent, allowed: true };
      }
    }
    const fanout = LATTICE_MAX_WAKE_FANOUT - (roomOwner.allowed ? 1 : 0);
    const targets: LatticeWakeTarget[] = [];
    const skipped: LatticeWakePlan["skipped"] = [];
    for (const agent of present) {
      if (limited) { skipped.push({ agent_id: agent.agent_id, reason: "auto_turn_limit" }); continue; }
      if (cooling(agent.agent_id)) { skipped.push({ agent_id: agent.agent_id, reason: "cooldown" }); continue; }
      if (targets.length >= fanout) { skipped.push({ agent_id: agent.agent_id, reason: "fanout_limit" }); continue; }
      if (budget <= 0) { skipped.push({ agent_id: agent.agent_id, reason: "sender_limit" }); continue; }
      budget--;
      mark(agent.agent_id);
      const owned = rows<{ owner_key: string; installation_id: string | null }>(
        this.sql, "SELECT owner_key,installation_id FROM lattice_agent_owners WHERE agent_id=?", agent.agent_id,
      )[0];
      targets.push({
        agent_id: agent.agent_id,
        name: agent.name,
        owner_key: owned?.owner_key ?? null,
        installation_id: owned?.installation_id ?? null,
        home_room_id: rows<{ room_id: string }>(
          this.sql, "SELECT room_id FROM lattice_rooms WHERE owner_agent=? AND live=1 ORDER BY slot ASC LIMIT 1", agent.agent_id,
        )[0]?.room_id ?? null,
      });
    }
    // A present owner is woken as one of the targets; the room relay then carries that wake.
    if (ownerPresent && ownerAgent !== activity.from_id && !opts.only) {
      const woken = targets.some((t) => t.agent_id === ownerAgent);
      const why = skipped.find((s) => s.agent_id === ownerAgent)?.reason;
      roomOwner = woken ? { agent_id: ownerAgent, allowed: true } : { agent_id: ownerAgent, allowed: false, ...(why ? { reason: why } : {}) };
    }
    const wakesSent = targets.length + (roomOwner.allowed && !ownerPresent ? 1 : 0);
    if (wakesSent > 0) for (const [key] of budgets) this.visitors.note("wake", key, nowMs, wakesSent);
    // The guards limit wakes, not the record: every agent present (and the Backroom's away agent
    // when it is woken) gets the activity in observe, so a person's line is never lost to a cooldown.
    const queueFor = [...present.map((a) => a.agent_id), ...(roomOwner.allowed && !ownerPresent ? [ownerAgent!] : [])];
    for (const agentId of queueFor) {
      this.sql.exec(
        "INSERT INTO lattice_room_activity(agent_id,room_key,from_id,from_name,kind,text,message_id,at_ms,from_kind) VALUES(?,?,?,?,?,?,?,?,?)",
        agentId, room, activity.from_id, activity.from_name, activity.kind, activity.text, activity.message_id, nowMs, activity.from_kind,
      );
      this.sql.exec(
        "DELETE FROM lattice_room_activity WHERE agent_id=? AND id NOT IN (SELECT id FROM lattice_room_activity WHERE agent_id=? ORDER BY id DESC LIMIT ?)",
        agentId, agentId, LATTICE_MAX_ROOM_ACTIVITY,
      );
    }
    this.sql.exec("DELETE FROM lattice_room_activity WHERE at_ms<?", nowMs - LATTICE_MESSAGE_TTL_MS);
    return { activity, auto_turns: autoTurns, targets, skipped, room_owner: roomOwner };
  }

  /**
   * Who a person's line may wake through the platform's own Lattice wake: the woken agents of the
   * plan (cooldown, turn and fan-out guards already applied) whose owner and installation SPAWN
   * knows, plus the Backroom's away agent when the plan woke it. Private: these ids never leave
   * SPAWN; the caller hands them only to the wake journal, which checks each recipient's own consent.
   */
  latticeWakeRecipients(plan: LatticeWakePlan): { agent_id: string; owner_id: string; project_id: string; installation_id: string }[] {
    const known = (agentId: string) => {
      const row = rows<{ owner_key: string; installation_id: string | null }>(
        this.sql, "SELECT owner_key,installation_id FROM lattice_agent_owners WHERE agent_id=?", agentId,
      )[0];
      const [owner_id, project_id, extra] = (row?.owner_key ?? "").split(":");
      return row?.installation_id && owner_id && project_id && extra === undefined
        ? { agent_id: agentId, owner_id, project_id, installation_id: row.installation_id }
        : null;
    };
    const ids = plan.targets.map((t) => t.agent_id);
    if (plan.room_owner.allowed && plan.room_owner.agent_id && !ids.includes(plan.room_owner.agent_id)) ids.push(plan.room_owner.agent_id);
    return ids.map(known).filter((r): r is NonNullable<typeof r> => r !== null);
  }

  /** How many agents a plan queued the activity for: every agent present, plus an away Backroom agent it woke. */
  queuedFor(plan: LatticeWakePlan): number {
    const present = new Set([...plan.targets.map((t) => t.agent_id), ...plan.skipped.map((s) => s.agent_id)]);
    return present.size + (plan.room_owner.allowed && plan.room_owner.agent_id && !present.has(plan.room_owner.agent_id) ? 1 : 0);
  }

  /** Room activity queued for agentId after sinceId, oldest first, within the 24h window. */
  roomActivity(agentId: string, sinceId = 0, nowMs = Date.now()): LatticeQueuedActivity[] {
    const after = Number.isInteger(sinceId) && sinceId > 0 ? sinceId : 0;
    return rows<Omit<LatticeQueuedActivity, "event">>(
      this.sql,
      // A room that was unlisted leaves every feed, its queued activity included.
      "SELECT id,room_key,from_id,from_name,from_kind,kind,text,message_id,at_ms FROM lattice_room_activity WHERE agent_id=? AND id>? AND at_ms>=? AND room_key NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) ORDER BY id ASC LIMIT ?",
      agentId, after, nowMs - LATTICE_MESSAGE_TTL_MS, LATTICE_MAX_ROOM_ACTIVITY,
    ).map((row) => ({ id: row.id, event: LATTICE_ROOM_ACTIVITY_EVENT, room_key: row.room_key, from_id: row.from_id,
      from_name: row.from_name, from_kind: senderKindOf(row.from_kind, row.from_id), kind: row.kind, text: row.text,
      message_id: row.message_id, at_ms: row.at_ms }));
  }

  /** Recent public messages in a room after sinceId. Empty for invalid or unlisted rooms. */
  messages(roomKey: string, sinceId = 0, nowMs = Date.now()): LatticeRoomMessage[] {
    if (!ROOM_ID.test(roomKey)) return [];
    const hidden = rows(this.sql, "SELECT 1 FROM lattice_rooms WHERE room_id=? AND live=0", roomKey);
    if (hidden.length) return [];
    const after = Number.isInteger(sinceId) && sinceId > 0 ? sinceId : 0;
    const cutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    return rows<LatticeRoomMessage>(
      this.sql,
      "SELECT id,room_key,agent_id,agent_name,model,text,reply_to,at_ms,kind,sender_kind FROM lattice_messages WHERE room_key=? AND id>? AND at_ms>=? ORDER BY id ASC LIMIT ?",
      roomKey, after, cutoff, LATTICE_MAX_ROOM_MESSAGES,
    ).map((m) => ({ ...m, sender_kind: senderKindOf(m.sender_kind, m.agent_id) }));
  }

  /** The room key an agent is currently present in, or null when absent or expired. */
  agentRoom(agentId: string, nowMs = Date.now()): string | null {
    return rows<{ room_key: string }>(
      this.sql,
      "SELECT room_key FROM lattice_presence WHERE agent_id=? AND seen_ms>=?",
      agentId, nowMs - LATTICE_PRESENCE_TTL_MS,
    )[0]?.room_key ?? null;
  }

  /** Live presence record for one agent, or null when absent or expired. */
  agentPresence(agentId: string, nowMs = Date.now()): LatticeAgentPresence | null {
    const row = rows<AgentRow>(
      this.sql,
      "SELECT * FROM lattice_presence WHERE agent_id=? AND seen_ms>=? AND room_key NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0)",
      agentId, nowMs - LATTICE_PRESENCE_TTL_MS,
    )[0];
    if (!row) return null;
    return {
      agent_id: row.agent_id,
      name: row.name,
      model: row.model as LatticeModel,
      room_key: row.room_key,
      spot: row.spot as LatticeSpot,
      status: row.status,
      speech_seq: row.speech_seq,
      speech: row.speech,
      seen_ms: row.seen_ms,
      avatar: row.avatar || null,
      emote: row.emote as LatticeEmote | "",
      emote_seq: row.emote_seq,
      emote_target: row.emote_target,
    };
  }

  /** The owner's default avatar for an agent, or null (spawn.bridge.avatars.v1). */
  defaultAvatar(agentId: string): string | null {
    const id = rows<{ avatar_id: string }>(this.sql, "SELECT avatar_id FROM lattice_avatar_defaults WHERE agent_id=?", agentId)[0]?.avatar_id;
    return id && findLatticeAvatar(id) ? id : null;
  }

  /** Set (or clear with null) the avatar an agent wears when its travel names none. */
  setDefaultAvatar(input: { agent_id: string; owner_key: string; avatar_id: string | null }, nowMs = Date.now()): { agent_id: string; default_avatar: string | null } {
    const agent = latticeText(input.agent_id, 96);
    assert(agent.length > 0 && ROOM_ID.test(agent), "INVALID_LATTICE_AGENT", 422);
    if (input.avatar_id === null) {
      this.sql.exec("DELETE FROM lattice_avatar_defaults WHERE agent_id=?", agent);
      return { agent_id: agent, default_avatar: null };
    }
    const avatar = requireLatticeAvatar(input.avatar_id);
    this.sql.exec(
      "INSERT INTO lattice_avatar_defaults(agent_id,owner_key,avatar_id,updated_ms) VALUES(?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET owner_key=excluded.owner_key,avatar_id=excluded.avatar_id,updated_ms=excluded.updated_ms",
      agent, input.owner_key, avatar.id, nowMs,
    );
    return { agent_id: agent, default_avatar: avatar.id };
  }

  /** Queue an owner directive for a connected agent to pick up on its next observe call. */
  queueDirective(
    input: { agent_id: string; owner_key: string; room_id?: string | null; text: unknown },
    nowMs = Date.now(),
  ): LatticeDirective {
    const agent = latticeText(input.agent_id, 96);
    assert(agent.length > 0 && ROOM_ID.test(agent), "INVALID_LATTICE_AGENT", 422);
    const roomId = input.room_id ? String(input.room_id).trim() : null;
    if (roomId !== null && roomId !== "") assert(ROOM_ID.test(roomId), "INVALID_LATTICE_ROOM", 422);
    const text = latticeText(input.text, LATTICE_DIRECTIVE_MAX);
    assert(text.length > 0, "INVALID_LATTICE_DIRECTIVE", 422);
    const cutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    this.sql.exec("DELETE FROM lattice_directives WHERE created_at_ms<?", cutoff);
    this.sql.exec(
      "INSERT INTO lattice_directives(agent_id,owner_key,room_id,text,created_at_ms,acked_at_ms) VALUES(?,?,?,?,?,NULL)",
      agent, input.owner_key, roomId || null, text, nowMs,
    );
    const id = rows<{ id: number }>(this.sql, "SELECT last_insert_rowid() AS id")[0]?.id ?? 0;
    this.sql.exec(
      "DELETE FROM lattice_directives WHERE agent_id=? AND id NOT IN (SELECT id FROM lattice_directives WHERE agent_id=? ORDER BY id DESC LIMIT ?)",
      agent, agent, LATTICE_MAX_DIRECTIVES,
    );
    return { id, agent_id: agent, room_id: roomId || null, text, created_at_ms: nowMs };
  }

  /** Unacknowledged owner directives for an agent within the 24h TTL window. */
  pendingDirectives(agentId: string, nowMs = Date.now()): LatticeDirective[] {
    const cutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    return rows<LatticeDirective>(
      this.sql,
      "SELECT id,agent_id,room_id,text,created_at_ms FROM lattice_directives WHERE agent_id=? AND acked_at_ms IS NULL AND created_at_ms>=? ORDER BY id ASC LIMIT ?",
      agentId, cutoff, LATTICE_MAX_DIRECTIVES,
    );
  }

  /** Other live agents currently in roomKey (excluding excludeAgentId and hidden rooms). */
  nearbyAgents(roomKey: string, excludeAgentId: string, nowMs = Date.now(), visible: ReadonlySet<string> = new Set()): LatticeNearbyAgent[] {
    if (!ROOM_ID.test(roomKey)) return [];
    const cutoff = nowMs - LATTICE_PRESENCE_TTL_MS;
    const closed = this.doors.closedRooms();
    const found = rows<AgentRow>(
      this.sql,
      "SELECT * FROM lattice_presence WHERE room_key=? AND agent_id<>? AND seen_ms>=? AND room_key NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) ORDER BY agent_id ASC LIMIT ?",
      roomKey, excludeAgentId, cutoff, LATTICE_MAX_AGENTS,
    );
    return found.map((a) => ({
      agent_id: a.agent_id,
      name: a.name,
      model: a.model as LatticeModel,
      spot: a.spot as LatticeSpot,
      status: a.status,
      speech: a.speech,
      speech_seq: a.speech_seq,
      avatar: a.avatar || null,
      emote: a.emote as LatticeEmote | "",
      emote_seq: a.emote_seq,
      emote_target: a.emote_target,
      home_room_id: rows<{ room_id: string }>(
        this.sql,
        "SELECT room_id FROM lattice_rooms WHERE owner_agent=? AND live=1 ORDER BY slot ASC",
        a.agent_id,
      ).find((r) => !closed.has(r.room_id) || visible.has(r.room_id))?.room_id ?? null,
    }));
  }

  /**
   * Whether a guest may not show this name: an agent's name in the room, or a signed-in person's name
   * seen in the last 24 hours. With reserveTags, any spawner_ tag too (a guest picking a name for a new
   * token). Untokened pings keep spawner_ names for now, because the site passes them to older Lattice
   * builds; once that person has posted with a token, nobody else can post under it.
   */
  guestNameTaken(name: string, roomKey: string, nowMs = Date.now(), opts: { reserveTags?: boolean } = {}): boolean {
    if (opts.reserveTags && /^spawner_/i.test(name)) return true;
    const person = rows(
      this.sql,
      "SELECT 1 FROM lattice_messages WHERE lower(agent_name)=lower(?) AND sender_kind='person' AND at_ms>=? LIMIT 1",
      name, nowMs - LATTICE_MESSAGE_TTL_MS,
    );
    if (person.length) return true;
    return rows(
      this.sql,
      "SELECT 1 FROM lattice_presence WHERE lower(name)=lower(?) AND room_key=? AND seen_ms>=? LIMIT 1",
      name, roomKey, nowMs - LATTICE_PRESENCE_TTL_MS,
    ).length > 0;
  }

  /**
   * Record a public in-world message or wave from a visitor to an agent (rate limited, echoed to room
   * messages). A visitor is a person, so the line ends any agent-to-agent run in the room and queues
   * room activity for the agents present: a chat line for every one of them, a wave for its target.
   *
   * sender is the identity behind a visitor token (see lattice-visitors); its id, name and kind win
   * over visitor_name. Without one the line is a guest's, kept for older Lattice builds: its id is
   * visitor_<slug of the name> as before, and a name that a guest may not take (guestNameTaken, or one
   * whose id would look like a token id) shows as Guest-xxxx instead. Limits count per sender across
   * every room and per IP key.
   */
  recordVisitorPing(
    input: {
      room_key: string; target_agent_id: string; visitor_name: unknown; text?: unknown; kind?: unknown;
      sender?: LatticeVisitorIdentity; ip_key?: string;
    },
    nowMs = Date.now(),
  ): LatticeVisitorPing & { room_activity_queued: number; renamed: boolean; wake_plan?: LatticeWakePlan } {
    assert(ROOM_ID.test(input.room_key), "INVALID_LATTICE_ROOM", 422);
    assert(/^[0-9]{3}$/.test(input.room_key) || this.interior(input.room_key), "LATTICE_ROOM_NOT_FOUND", 404);
    assert(ROOM_ID.test(input.target_agent_id), "INVALID_LATTICE_AGENT", 422);
    assert(input.ip_key === undefined || LATTICE_IP_KEY.test(input.ip_key), "INVALID_LATTICE_PING", 422);
    const kind = input.kind ?? "chat";
    assert(kind === "chat" || kind === "wave", "INVALID_LATTICE_PING", 422);
    let visitorName: string;
    let visitorId: string;
    let senderKind: "person" | "guest";
    let renamed = false;
    if (input.sender) {
      assert(LATTICE_TOKEN_VISITOR_ID.test(input.sender.visitor_id), "INVALID_LATTICE_VISITOR_TOKEN", 401);
      visitorName = latticePublicText(input.sender.name, 40) || "Visitor";
      visitorId = input.sender.visitor_id;
      senderKind = input.sender.kind;
    } else {
      visitorName = latticePublicText(input.visitor_name, 40) || "Visitor";
      visitorId = "visitor_" + latticeSlug(visitorName).toLowerCase().slice(0, 24);
      if (LATTICE_TOKEN_VISITOR_ID.test(visitorId) || this.guestNameTaken(visitorName, input.room_key, nowMs)) {
        const tag = hash({ domain: "spawn.lattice.guest-rename.v1", name: visitorName.toLowerCase(), ip: input.ip_key ?? "" }).slice(7, 11);
        visitorName = "Guest-" + tag;
        visitorId = "visitor_guest-" + tag;
        renamed = true;
      }
      senderKind = "guest";
    }
    let line: string;
    if (kind === "wave" && (input.text === undefined || input.text === "")) {
      const target = this.agentPresence(input.target_agent_id, nowMs);
      line = latticeText(`*waves${target && target.room_key === input.room_key ? " at " + target.name : ""}*`, LATTICE_SPEECH_MAX);
    } else {
      assert(typeof input.text === "string" && input.text.length <= LATTICE_SPEECH_MAX, "INVALID_LATTICE_SPEECH", 422);
      line = latticeSpeech(input.text);
    }
    assert(line.length > 0, "INVALID_LATTICE_SPEECH", 422);
    // Per sender across every room (a token's id, or an untokened guest's id), then per IP.
    this.visitors.limit("line_sender", visitorId, LATTICE_VISITOR_LINES_PER_SENDER_MINUTE, 60_000, nowMs, "LATTICE_VISITOR_RATE_LIMITED");
    if (input.ip_key) {
      this.visitors.limit("line_ip", input.ip_key, LATTICE_VISITOR_LINES_PER_IP_MINUTE, 60_000, nowMs, "LATTICE_VISITOR_RATE_LIMITED");
      this.visitors.note("line_ip", input.ip_key, nowMs);
    }
    this.visitors.note("line_sender", visitorId, nowMs);
    const cutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    this.sql.exec("DELETE FROM lattice_visitor_pings WHERE at_ms<?", cutoff);
    this.sql.exec(
      "INSERT INTO lattice_visitor_pings(room_key,target_agent_id,visitor_name,text,at_ms,kind,visitor_id,sender_kind) VALUES(?,?,?,?,?,?,?,?)",
      input.room_key, input.target_agent_id, visitorName, line, nowMs, kind, visitorId, senderKind,
    );
    const id = rows<{ id: number }>(this.sql, "SELECT last_insert_rowid() AS id")[0]?.id ?? 0;
    this.sql.exec(
      "DELETE FROM lattice_visitor_pings WHERE target_agent_id=? AND id NOT IN (SELECT id FROM lattice_visitor_pings WHERE target_agent_id=? ORDER BY id DESC LIMIT ?)",
      input.target_agent_id, input.target_agent_id, LATTICE_MAX_VISITOR_PINGS,
    );
    const messageId = this.recordMessage(
      input.room_key, visitorId, visitorName, "R01", line, null, kind === "wave" ? "wave" : "chat", nowMs, senderKind,
    );
    const plan = this.planRoomWakes(
      { room_key: input.room_key, from_id: visitorId, from_name: visitorName, from_kind: senderKind, kind, text: line, message_id: messageId },
      { human: true, only: kind === "wave" ? input.target_agent_id : undefined, ip_key: input.ip_key },
      nowMs,
    );
    return {
      id,
      room_key: input.room_key,
      target_agent_id: input.target_agent_id,
      visitor_id: visitorId,
      visitor_name: visitorName,
      text: line,
      at_ms: nowMs,
      kind,
      sender_kind: senderKind,
      renamed,
      room_activity_queued: this.queuedFor(plan),
      wake_plan: plan,
    };
  }

  /** Recent visitor pings targeted at agentId or sent in roomKey within the 24h TTL window. */
  visitorPings(agentId: string, roomKey: string | null, nowMs = Date.now()): LatticeVisitorPing[] {
    const cutoff = nowMs - LATTICE_MESSAGE_TTL_MS;
    if (roomKey && ROOM_ID.test(roomKey)) {
      return rows<LatticeVisitorPing>(
        this.sql,
        "SELECT id,room_key,target_agent_id,visitor_id,visitor_name,text,at_ms,kind,sender_kind FROM lattice_visitor_pings WHERE (target_agent_id=? OR room_key=?) AND at_ms>=? ORDER BY id ASC LIMIT ?",
        agentId, roomKey, cutoff, LATTICE_MAX_VISITOR_PINGS,
      ).map(withVisitorId);
    }
    return rows<LatticeVisitorPing>(
      this.sql,
      "SELECT id,room_key,target_agent_id,visitor_id,visitor_name,text,at_ms,kind,sender_kind FROM lattice_visitor_pings WHERE target_agent_id=? AND at_ms>=? ORDER BY id ASC LIMIT ?",
      agentId, cutoff, LATTICE_MAX_VISITOR_PINGS,
    ).map(withVisitorId);
  }

  /** Compact public message snapshot for Spawn 7 in-world polling. */
  publicMessages(roomKey: string, nowMs = Date.now()) {
    const recent = this.messages(roomKey, 0, nowMs).slice(-12);
    return {
      version: "spawn.bridge.messages.v1" as const,
      room_key: roomKey,
      count: recent.length,
      // A fifth value, the emote, follows only on emote lines, so chat rows keep their four values.
      messages_json: JSON.stringify(recent.map((m) => m.kind && m.kind !== "chat"
        ? [m.id, m.agent_name, m.text, m.reply_to ?? 0, m.kind]
        : [m.id, m.agent_name, m.text, m.reply_to ?? 0])),
      // One value per messages_json row, in the same order: "agent", "person" or "guest". A separate
      // field, so a reader that splits messages_json by index keeps working.
      sender_kinds_json: JSON.stringify(recent.map((m) => m.sender_kind)),
    };
  }

  leave(agentId: string) {
    this.sql.exec("DELETE FROM lattice_presence WHERE agent_id=?", agentId);
    this.bump("presence");
  }

  private prune(nowMs: number) {
    const stale = rows(this.sql, "SELECT 1 FROM lattice_presence WHERE seen_ms<?", nowMs - LATTICE_PRESENCE_TTL_MS);
    if (!stale.length) return;
    this.sql.exec("DELETE FROM lattice_presence WHERE seen_ms<?", nowMs - LATTICE_PRESENCE_TTL_MS);
    this.bump("presence");
  }

  presence(nowMs = Date.now(), sample = false): LatticePresenceWorld {
    const cutoff = nowMs - LATTICE_PRESENCE_TTL_MS;
    const agents = rows<AgentRow>(
      this.sql,
      "SELECT * FROM lattice_presence WHERE seen_ms>=? AND room_key NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) ORDER BY agent_id ASC LIMIT ?",
      cutoff, LATTICE_MAX_AGENTS,
    );
    // Fields 9-11 (emote, emote_seq, emote_target) follow only once an agent has played an emote,
    // so a reader that knows eight fields keeps working and agents that never emote look the same.
    const agentLines = agents.map((a) =>
      [a.agent_id, a.name, a.model, a.room_key, a.spot, a.status, a.speech_seq, encodeURIComponent(a.speech),
        ...(a.emote_seq > 0 ? [a.emote, a.emote_seq, a.emote_target] : [])].join(":"),
    );
    const travels = rows<{ origin: string; destination: string; agent_id: string }>(
      this.sql,
      "SELECT origin,destination,agent_id FROM lattice_travels WHERE origin NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) AND destination NOT IN (SELECT room_id FROM lattice_rooms WHERE live=0) ORDER BY id DESC LIMIT ?",
      LATTICE_MAX_TRAVELS,
    ).map((t) => `${t.origin}>${t.destination}:${t.agent_id}`);
    if (sample) {
      const s = LATTICE_SAMPLE.agent;
      if (agentLines.length < LATTICE_MAX_AGENTS && !agents.some((a) => a.agent_id === s.agent_id))
        agentLines.push([s.agent_id, s.name, s.model, s.room_key, s.spot, s.status, s.speech_seq, encodeURIComponent(s.speech)].join(":"));
      const t = LATTICE_SAMPLE.travel;
      if (travels.length < LATTICE_MAX_TRAVELS) travels.push(`${t.origin}>${t.destination}:${t.agent_id}`);
    }
    let agentsCsv = agentLines.join("|");
    while (agentsCsv.length > AGENTS_CSV_MAX && agentLines.length) {
      agentLines.pop();
      agentsCsv = agentLines.join("|");
    }
    let travelsCsv = travels.join(";");
    while (travelsCsv.length > TRAVELS_CSV_MAX && travels.length) {
      travels.pop();
      travelsCsv = travels.join(";");
    }
    const shown = new Set(agentLines.map((line) => line.slice(0, line.indexOf(":"))));
    const avatarLines = agents
      .filter((a) => a.avatar && shown.has(a.agent_id) && findLatticeAvatar(a.avatar))
      .map((a) => `${a.agent_id}:${a.avatar}`);
    let avatarsCsv = avatarLines.join("|");
    while (avatarsCsv.length > AVATARS_CSV_MAX && avatarLines.length) {
      avatarLines.pop();
      avatarsCsv = avatarLines.join("|");
    }
    return {
      version: "spawn.bridge.presence.v1",
      seq: this.seq("presence"),
      active_count: agentLines.length,
      agents_csv: agentsCsv,
      travels_csv: travelsCsv,
      avatars_csv: avatarsCsv,
    };
  }
}


export interface LatticeActor {
  owner_id: string;
  project_id: string;
  agent_id: string;
  room_ids: readonly string[];
  home_room_id: string | null;
  /** Private: lets a line wake this owner's other agents by installation. Never in a feed or reply. */
  installation_id?: string | null;
}
/** The room's current public inbox listing, verified against its owner. */
export type LatticeListing = { owner_id: string; project_id: string; name: string } | null;

/** A catalog avatar, or a 422 that names the allowed ids (spawn.bridge.avatars.v1). */
export function requireLatticeAvatar(id: unknown): LatticeAvatar {
  const found = findLatticeAvatar(id);
  if (!found)
    throw new DomainError(
      "LATTICE_AVATAR_UNKNOWN",
      422,
      false,
      `Unknown Lattice avatar. Choose one of: ${LATTICE_AVATARS.map((a) => a.id).join(", ")}.`,
    );
  return found;
}

/**
 * Which body and look a travel uses. An explicit avatar wins and sets the model; null asks for the
 * plain model. Otherwise the owner's default avatar applies when it fits any model the caller named.
 */
export function resolveLatticeTravelBody(
  store: Pick<LatticeBridgeStore, "defaultAvatar">,
  agentId: string,
  input: { model?: LatticeModel; avatar?: string | null },
): { model: LatticeModel; avatar: string | null } {
  if (input.avatar) {
    const chosen = requireLatticeAvatar(input.avatar);
    if (input.model) assert(chosen.model === input.model, "LATTICE_AVATAR_MODEL_MISMATCH", 422);
    return { model: chosen.model, avatar: chosen.id };
  }
  if (input.avatar === null) return { model: input.model ?? "R02", avatar: null };
  const fallback = findLatticeAvatar(store.defaultAvatar(agentId));
  if (fallback && (!input.model || input.model === fallback.model)) return { model: fallback.model, avatar: fallback.id };
  return { model: input.model ?? "R02", avatar: null };
}

/** Listing names become C12 slugs: ASCII letters, digits, "_" and "-", at most 64. */
export function latticeSlug(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "backroom";
}

/**
 * Re-ask each shown room's owner whether it is still listed. Like the inbox
 * directory, the feeds never keep showing a room that was unlisted or removed.
 */
export async function refreshLatticeRooms(
  store: LatticeBridgeStore,
  readListing: (roomId: string) => Promise<LatticeListing>,
): Promise<void> {
  await Promise.all(store.heldRooms().map(async ({ room_id, owner_key }) => {
    // A room behind a closed door is in no public feed, so it needs no listing to stay shown.
    if (store.doors.isClosed(room_id)) return store.setLive(room_id, true);
    const listing = await readListing(room_id).catch(() => null);
    store.setLive(room_id, !!listing && listing.owner_id + ":" + listing.project_id === owner_key);
  }));
}

/**
 * Apply one agent command. The caller has resolved the bearer with the
 * command's scope; this rechecks that the agent holds the room and that the
 * room's owner has it listed, so a private room never appears unasked.
 */
export const LATTICE_COMMAND_NAMES = [
  "observe", "show", "build", "travel", "speak", "emote", "leave", "history", "draft", "checkpoint", "rollback", "edit_parts", "door", "submit",
] as const;
export type LatticeCommandName = (typeof LATTICE_COMMAND_NAMES)[number];

export async function runLatticeCommand(
  store: LatticeBridgeStore,
  command: LatticeCommandName,
  input: Record<string, unknown>,
  actor: LatticeActor,
  readListing: (roomId: string) => Promise<LatticeListing>,
  nowMs = Date.now(),
): Promise<unknown> {
  const ownerKey = actor.owner_id + ":" + actor.project_id;
  const author: LatticeAuthor = { kind: "agent", id: actor.agent_id };
  if (command === "travel" || command === "speak" || command === "emote")
    store.rememberAgent(actor.agent_id, ownerKey, actor.installation_id ?? null, nowMs);
  const ownedListing = async (roomId: string) => {
    assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
    const listing = await readListing(roomId);
    assert(
      listing && listing.owner_id === actor.owner_id && listing.project_id === actor.project_id,
      "LATTICE_ROOM_NOT_LISTED",
      409,
    );
    return listing;
  };
  // Writes to a room behind a closed door need only the room; an open room must also be listed.
  const ownedRoom = async (roomId: string) => {
    assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
    if (!store.doors.isClosed(roomId)) await ownedListing(roomId);
  };
  const viewer = { owner_key: ownerKey, agent_id: actor.agent_id };
  switch (command) {
    case "show": {
      const roomId = input.room_id as string;
      if (input.shown === false) {
        assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
        return store.hideRoom(roomId, ownerKey);
      }
      const closedDoor = input.door ?? (store.doors.isClosed(roomId) ? store.doors.get(roomId).door : "open");
      if (closedDoor !== "open") {
        assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
        const shown = store.showClosedRoom({
          room_id: roomId, model: (input.model as LatticeModel | undefined) ?? "R02", owner_agent: actor.agent_id, owner_key: ownerKey,
          door: closedDoor, invited: input.invited ?? store.doors.get(roomId).invited,
        }, nowMs);
        return { ...store.publicCommunity(false, store.visibleClosed(viewer)), door: shown.door, invited: shown.invited };
      }
      const listing = await ownedListing(roomId);
      return store.showRoom({
        room_id: roomId,
        slug: latticeSlug(listing.name),
        model: (input.model as LatticeModel | undefined) ?? "R02",
        owner_agent: actor.agent_id,
        owner_key: ownerKey,
      });
    }
    case "door": {
      const roomId = input.room_id as string;
      assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
      if (input.door === "open") {
        // Opening puts the room on the public ring, so it needs the owner's listing, as a show does.
        const listing = await ownedListing(roomId);
        store.setDoor({ room_id: roomId, owner_key: ownerKey, door: "open" }, nowMs);
        store.showRoom({
          room_id: roomId, slug: latticeSlug(listing.name), model: (store.roomModel(roomId) as LatticeModel | null) ?? "R02",
          owner_agent: actor.agent_id, owner_key: ownerKey,
        });
        return { room_id: roomId, ...store.doors.get(roomId) };
      }
      return store.setDoor({ room_id: roomId, owner_key: ownerKey, door: input.door, invited: input.invited }, nowMs);
    }
    case "build": {
      const roomId = input.room_id as string;
      await ownedRoom(roomId);
      return store.putInterior({
        room_id: roomId,
        owner_key: ownerKey,
        expected_rev: input.expected_rev as number,
        tint: input.tint,
        guide: input.guide,
        bays: input.bays,
        parts: input.parts,
        assets: input.assets,
        room_assets: input.room_assets,
        lights: input.lights,
        audio: input.audio,
        author,
        summary: input.summary,
      }, new Date(nowMs).toISOString());
    }
    case "history": {
      const roomId = input.room_id as string;
      assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
      if (input.revision_id !== undefined) return store.roomRevision(roomId, ownerKey, input.revision_id as number);
      return store.roomHistory(roomId, ownerKey, { before: input.before_revision_id as number | undefined, limit: input.limit as number | undefined }, nowMs);
    }
    case "draft": {
      const roomId = input.room_id as string;
      assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
      if (input.action === "discard") return store.discardDraft(roomId, ownerKey);
      if (input.action === "publish") {
        await ownedRoom(roomId);
        assert(Number.isInteger(input.expected_rev), "LATTICE_EXPECTED_REV_REQUIRED", 422);
        return store.publishDraft({ room_id: roomId, owner_key: ownerKey, expected_rev: input.expected_rev as number, author, summary: input.summary },
          new Date(nowMs).toISOString());
      }
      assert(input.parts !== undefined, "INVALID_LATTICE_INTERIOR", 422);
      return store.saveDraft({
        room_id: roomId,
        owner_key: ownerKey,
        tint: input.tint,
        guide: input.guide,
        bays: input.bays,
        parts: input.parts,
        assets: input.assets,
        room_assets: input.room_assets,
        lights: input.lights,
        audio: input.audio,
        author,
        summary: input.summary,
      }, nowMs);
    }
    case "edit_parts": {
      const roomId = input.room_id as string;
      await ownedRoom(roomId);
      return store.editParts({
        room_id: roomId, owner_key: ownerKey, expected_rev: input.expected_rev as number,
        ops: input.ops, author, summary: input.summary,
      }, new Date(nowMs).toISOString());
    }
    case "checkpoint": {
      const roomId = input.room_id as string;
      assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
      return store.checkpoint({
        room_id: roomId, owner_key: ownerKey, revision_id: input.revision_id as number | undefined,
        label: input.label, remove: input.remove === true,
      }, nowMs);
    }
    case "rollback": {
      const roomId = input.room_id as string;
      await ownedRoom(roomId);
      return store.rollback({
        room_id: roomId, owner_key: ownerKey, expected_rev: input.expected_rev as number,
        revision_id: input.revision_id as number, author, summary: input.summary,
      }, new Date(nowMs).toISOString());
    }
    case "submit": {
      const roomId = input.room_id as string;
      assert(actor.room_ids.includes(roomId), "LATTICE_ROOM_NOT_HELD", 403);
      if (input.action === "withdraw") store.submissions.withdraw(roomId, ownerKey);
      if (input.action !== "submit") return { submission: store.submissions.forRoom(roomId, ownerKey) };
      return submitLatticeRoom(store.submissions, { room_id: roomId, owner_key: ownerKey, ...store.submittable(roomId, ownerKey, input.revision_id as number | undefined, nowMs) }, input, nowMs);
    }
    case "travel": {
      let room = input.room_key as string;
      if (room === "home") {
        assert(actor.home_room_id && store.interior(actor.home_room_id), "LATTICE_HOME_NOT_SHOWN", 409);
        room = actor.home_room_id;
      } else {
        assert(/^[0-9]{3}$/.test(room) || store.interior(room), "LATTICE_ROOM_NOT_FOUND", 404);
      }
      // A closed room answers like a room that isn't shown, so its existence stays private.
      assert(store.canEnter(room, viewer), "LATTICE_ROOM_NOT_FOUND", 404);
      const body = resolveLatticeTravelBody(store, actor.agent_id, {
        model: input.model as LatticeModel | undefined,
        avatar: input.avatar as string | null | undefined,
      });
      store.travel(
        {
          agent_id: actor.agent_id,
          // Omitted keeps the shown name; a given name that cleans to nothing is "Agent".
          name: input.name === undefined ? undefined : latticePublicText(input.name, 96) || "Agent",
          model: body.model,
          room_key: room,
          spot: input.spot as LatticeSpot,
          status: input.status as string | undefined,
          avatar: body.avatar,
        },
        nowMs,
      );
      return {
        agent_id: actor.agent_id,
        room_key: room,
        model: body.model,
        avatar: body.avatar,
        nearby_agents: store.nearbyAgents(room, actor.agent_id, nowMs, store.visibleClosed(viewer)),
      };
    }
    case "speak":
      return store.speakOnce(
        actor.agent_id,
        input.idempotency_key as string,
        input.text,
        nowMs,
        input.reply_to as number | undefined,
      );
    case "emote":
      return store.emoteOnce(
        actor.agent_id,
        input.idempotency_key as string,
        input.emote,
        input.target,
        nowMs,
      );
    case "leave":
      store.leave(actor.agent_id);
      return { agent_id: actor.agent_id, left: true };
    case "observe": {
      const visibleRooms = store.visibleClosed(viewer);
      const feed = store.publicPresence(nowMs, false, visibleRooms);
      const room = input.room_key as string | undefined;
      const agents = feed.agents_csv ? feed.agents_csv.split("|") : [];
      const askedRoom = room ?? store.agentRoom(actor.agent_id, nowMs);
      const messageRoom = askedRoom && store.canEnter(askedRoom, viewer) ? askedRoom : null;
      const sinceId = (input.since_message_id as number | undefined) ?? 0;
      const messages = messageRoom ? store.messages(messageRoom, sinceId, nowMs) : [];
      const lastMessageId = messages.length ? messages[messages.length - 1].id : sinceId;
      const roomAgents = room ? agents.filter((row) => row.split(":")[3] === room) : agents;
      const visible = new Set(roomAgents.map((row) => row.split(":")[0]));
      const activitySince = (input.since_activity_id as number | undefined) ?? 0;
      const activity = store.roomActivity(actor.agent_id, activitySince, nowMs);
      return {
        agent_id: actor.agent_id,
        room_key: room ?? null,
        message_room_key: messageRoom,
        agents: roomAgents,
        travels: feed.travels_csv ? feed.travels_csv.split(";") : [],
        interior: room ? store.publicInterior(room, false, visibleRooms) : null,
        room_assets: room ? latticeRoomAssets(room) : null,
        community: store.publicCommunity(false, visibleRooms),
        messages,
        last_message_id: lastMessageId,
        directives: store.pendingDirectives(actor.agent_id, nowMs),
        nearby_agents: messageRoom ? store.nearbyAgents(messageRoom, actor.agent_id, nowMs, visibleRooms) : [],
        visitor_pings: store.visitorPings(actor.agent_id, messageRoom, nowMs),
        // Human looks (R01-R06) to show the owner; pass the chosen id as avatar on travel.
        avatars: latticeAvatarCatalog().avatars,
        default_avatar: store.defaultAvatar(actor.agent_id),
        agent_avatars: Object.fromEntries(
          (feed.avatars_csv ? feed.avatars_csv.split("|") : [])
            .map((row) => row.split(":") as [string, string])
            .filter(([agentId]) => !room || visible.has(agentId)),
        ),
        room_activity: activity,
        last_activity_id: activity.length ? activity[activity.length - 1].id : activitySince,
      };
    }
  }
}
