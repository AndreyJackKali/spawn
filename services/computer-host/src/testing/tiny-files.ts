import { posix } from "node:path";
import type { FileEntry } from "../provider.ts";
import type { TinyFiles } from "./tiny-shell.ts";

/** The files of a machine that isn't real, as a program in it would see them. */
const WORKSPACE = "/workspace";

/** The workspace disk over the boot disk. */
export function mounted(boot: TinyFiles, workspace: TinyFiles | null): TinyFiles {
  const pick = (path: string) => (workspace && (path === WORKSPACE || path.startsWith(`${WORKSPACE}/`)) ? workspace : boot);
  return {
    get: (path: string) => pick(path).get(path), has: (path: string) => pick(path).has(path),
    set(path: string, file: never) { pick(path).set(path, file); return this; }, delete: (path: string) => pick(path).delete(path),
    keys: () => [...boot.keys(), ...(workspace?.keys() ?? [])][Symbol.iterator](),
  } as unknown as TinyFiles;
}
export const bytesIn = (files: TinyFiles) => [...files.values()].reduce((sum, file) => sum + (file.type === "file" ? file.bytes.byteLength : 0), 0);

export function entryAt(files: TinyFiles, path: string): FileEntry | null {
  if (path === WORKSPACE || path === "/") return { name: posix.basename(path), type: "folder", bytes: 0, modified_ms: 0 };
  const file = files.get(path);
  return file ? { name: posix.basename(path), type: file.type, bytes: file.type === "file" ? file.bytes.byteLength : 0, modified_ms: file.modified_ms } : null;
}
/** Null when there is no such folder. */
export function listAt(files: TinyFiles, path: string): FileEntry[] | null {
  const under = path === "/" ? "/" : `${path}/`;
  if (path !== WORKSPACE && path !== "/" && files.get(path)?.type !== "folder") return null;
  return [...files.keys()].filter((name) => name.startsWith(under) && !name.slice(under.length).includes("/")).sort().map((name) => entryAt(files, name)!);
}
export function removeAt(files: TinyFiles, path: string): void {
  for (const name of [...files.keys()]) if (name === path || name.startsWith(`${path}/`)) files.delete(name);
}
/** The path with every link followed, null when nothing is there, "loop" when it never ends. */
export function realpathAt(files: TinyFiles, path: string): string | null {
  let at = "/";
  const left = path.split("/").filter(Boolean);
  for (let steps = 0; left.length > 0; steps++) {
    if (steps > 200) return "loop";
    const next = posix.join(at, left.shift()!), file = files.get(next);
    if (file?.type === "link") { left.unshift(...file.to.split("/").filter(Boolean)); if (file.to.startsWith("/")) at = "/"; continue; }
    // A folder that nobody made by itself is there when something is in it.
    if (!file && next !== "/" && next !== WORKSPACE && ![...files.keys()].some((name) => name.startsWith(`${next}/`))) return null;
    at = next;
  }
  return at;
}
