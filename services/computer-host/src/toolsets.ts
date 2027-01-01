import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ComputerSize, ToolsetPin } from "./contract.ts";
import type { ToolsetPort } from "./ports.ts";

/** One version of a tool set, as `backrooms/toolsets/<id>.v<version>/toolset.json` has it. */
export interface Toolset {
  id: string;
  version: number;
  image: string;
  size: ComputerSize;
  boot_disk_gib: number;
  provides: { name: string; check: string[] }[];
  sites: string[];
  restart: string[];
  review: { state: "proposed" | "reviewed" | "retired" };
}
const GIB = 1024 ** 3;
const REVIEW_STATES = new Set(["proposed", "reviewed", "retired"]);
const digestOf = (set: Toolset) => set.image.slice(set.image.indexOf("@") + 1);
export const pinOf = (set: Toolset): ToolsetPin => ({ id: set.id, version: set.version, digest: digestOf(set) });

/** The reviewed tool sets in a folder. `backrooms/toolsets/check.mjs` checks
 * their form. A proposed one is not here, so no computer can be made from it. */
export class FileToolsets implements ToolsetPort {
  private byDigest = new Map<string, Toolset>();
  constructor(folder: string) {
    for (const one of readdirSync(folder, { withFileTypes: true })) {
      if (!one.isDirectory()) continue;
      const set = JSON.parse(readFileSync(join(folder, one.name, "toolset.json"), "utf8")) as Omit<Toolset, "image"> & { schema: string; image: string | null };
      if (set.schema !== "spawn.toolset.v1") throw new Error(`${one.name}: another schema than this host knows`);
      const state = set.review?.state;
      if (typeof state !== "string" || !REVIEW_STATES.has(state)) throw new Error(`${one.name}: unknown review state`);
      if (state === "proposed" || set.image === null) continue;
      if (typeof set.image !== "string" || !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(set.image)) throw new Error(`${one.name}: its image has no digest`);
      if (typeof set.boot_disk_gib !== "number" || !Number.isFinite(set.boot_disk_gib) || set.boot_disk_gib <= 0) throw new Error(`${one.name}: invalid boot_disk_gib`);
      const known = set as Toolset;
      if (this.byDigest.has(digestOf(known))) throw new Error(`${one.name}: another tool set has the same image`);
      this.byDigest.set(digestOf(known), known);
    }
  }
  find(digest: string) {
    const set = this.byDigest.get(digest);
    return set ? { image: set.image, boot_disk_bytes: set.boot_disk_gib * GIB, retired: set.review.state === "retired", restart: set.restart } : null;
  }
  /** Those that new computers may get. */
  current(): Toolset[] { return [...this.byDigest.values()].filter((set) => set.review.state === "reviewed"); }
}
