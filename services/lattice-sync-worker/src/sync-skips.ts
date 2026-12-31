import type { Game } from "./game-repo";

/** What earlier runs learned about assets they couldn't import. It lives beside `yardIndex.js` in the game. */
export const SKIPS_FILE = "latticeSyncSkips.json";

export interface Skips {
  /** SHA-256 -> why `prepareGlbForYard` refuses exactly those bytes. Never downloaded again under the same rules. */
  rejected: Record<string, string>;
  /** SHA-256 of assets that failed for a reason that can pass, longest ago first. Tried after everything new. */
  retry: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Only a memory: a file that is missing, unreadable or from other rules means every asset is tried again. */
export function readSkips(game: Game, rules: number): Skips {
  try {
    const found: unknown = JSON.parse(game.read(SKIPS_FILE) ?? "null");
    if (!isRecord(found) || !isRecord(found.rejected) || !Array.isArray(found.retry)) throw new Error("skips");
    const rejected = found.rules === rules ? Object.entries(found.rejected).filter((e): e is [string, string] => typeof e[1] === "string") : [];
    return { rejected: Object.fromEntries(rejected), retry: found.retry.filter((sha): sha is string => typeof sha === "string") };
  } catch {
    return { rejected: {}, retry: [] };
  }
}

/** The file's new text, or null when the game already holds it or there is nothing to remember. */
export function skipsToWrite(game: Game, rules: number, skips: Skips): string | null {
  const before = game.read(SKIPS_FILE);
  if (before === null && skips.retry.length === 0 && Object.keys(skips.rejected).length === 0) return null;
  const text = JSON.stringify({ rules, rejected: skips.rejected, retry: skips.retry }, null, 1) + "\n";
  return text === before ? null : text;
}
