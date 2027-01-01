#!/usr/bin/env node
/**
 * Builds on their way into Lattice: one folder each, lattice/builds/<id>/build.json.
 * Zero dependencies (Node.js 24+). Nothing here sends anything to Spawn.
 *
 *   node lattice/builds.mjs check [id...]            every build and the approvals
 *   node lattice/builds.mjs add FILE                 save a submitted build into its folder
 *   node lattice/builds.mjs from-room FILE --name NORTH-LOFT --title ... --summary ... --made-by SPAWN-HANDLE --source ... [--license MIT] [--id north-loft] --upload-ok
 *                                                    a build from a saved spawn_lattice_observe answer; after a rename, --id keeps the old id
 *   node lattice/builds.mjs prepare ID               fill in each model's hash, size and triangle count from its .glb
 *   node lattice/builds.mjs plan ID > plan.svg       a floor plan of a room, for the reviewer
 *   node lattice/builds.mjs approve ID --by HANDLE   maintainers only: approve exactly this version
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  approvedListErrors, blockedText, buildDigest, buildErrors, buildFromInterior, ENVELOPE, MAX_BUILD_BYTES, MAX_GLB_BYTES,
} from "../protocol/spawn-backend/src/lattice-build.mjs";
import { nameDisguise } from "../protocol/spawn-backend/src/name-disguise.mjs";
import { labelledKey, SECRET_PATTERNS } from "../protocol/spawn-backend/src/secret-patterns.mjs";
import { inspectGlb, inspectPreviewImage, MAX_PREVIEW_BYTES, MIN_PREVIEW_WIDTH, parseStrictJson, REQUIRED_PREVIEWS } from "./check.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const PATHS = {
  builds: join(here, "builds"),
  approved: join(here, "catalog/approved-builds.v1.json"),
  codeowners: join(here, "../.github/CODEOWNERS"),
};
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const pretty = (value) => JSON.stringify(value, null, 1).replace(/\[\n\s+((?:[^[\]{}]|\[\])*?)\n\s+\]/g, (_, row) => `[${row.replace(/\n\s+/g, " ")}]`) + "\n";

const BUILD_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NOFOLLOW_READ = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const EXCL_STAGE_WRITE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);
const xmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function assertBuildId(id) {
  if (typeof id !== "string" || !BUILD_ID.test(id)) throw new Error("build id must be lowercase letters, digits and hyphens");
}

async function readPinnedRegularFile(path, maxBytes, io = {}) {
  const ioLstat = io.lstat ?? lstat;
  const ioOpen = io.open ?? open;
  const pre = await ioLstat(path);
  if (pre.isSymbolicLink() || !pre.isFile()) throw new Error("must be a regular file");
  if (pre.size > maxBytes) throw new Error(`is over ${maxBytes} bytes`);
  let fh;
  try {
    fh = await ioOpen(path, NOFOLLOW_READ);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error("must be a regular file");
    throw err;
  }
  try {
    const info = await fh.stat({ bigint: true });
    if (!info.isFile()) throw new Error("must be a regular file");
    const expectedSize = Number(info.size);
    if (expectedSize > maxBytes) throw new Error(`is over ${maxBytes} bytes`);
    const buf = Buffer.allocUnsafe(expectedSize + 1);
    let offset = 0;
    while (offset <= expectedSize) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw new Error(`is over ${maxBytes} bytes`);
    if (offset !== expectedSize) throw new Error("file changed size while reading");
    return { bytes: buf.subarray(0, offset), stat: info };
  } finally {
    await fh.close();
  }
}

async function readRegularFile(path, maxBytes, io = {}) {
  const { bytes } = await readPinnedRegularFile(path, maxBytes, io);
  return bytes;
}

async function verifyBuildFileUnchanged(path, original, ioLstat, ioOpen) {
  const pre = await ioLstat(path);
  if (pre.isSymbolicLink() || !pre.isFile()) throw new Error("must be a regular file");
  let fh;
  try {
    fh = await ioOpen(path, NOFOLLOW_READ);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error("must be a regular file");
    throw err;
  }
  try {
    const info = await fh.stat({ bigint: true });
    if (!info.isFile()) throw new Error("must be a regular file");
    if (
      info.dev !== original.stat.dev ||
      info.ino !== original.stat.ino ||
      info.size !== original.stat.size ||
      info.mtimeNs !== original.stat.mtimeNs
    ) {
      throw new Error(`build.json changed while preparing: ${path}`);
    }
    const verifyBuf = Buffer.allocUnsafe(original.bytes.byteLength + 1);
    let offset = 0;
    while (offset <= original.bytes.byteLength) {
      const { bytesRead } = await fh.read(verifyBuf, offset, verifyBuf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== original.bytes.byteLength || Buffer.compare(verifyBuf.subarray(0, offset), original.bytes) !== 0) {
      throw new Error(`build.json changed while preparing: ${path}`);
    }
  } finally {
    await fh.close();
  }
}

async function writeBuildFileIfUnchanged(path, original, text, io = {}) {
  const ioLstat = io.lstat ?? lstat;
  const ioOpen = io.open ?? open;
  const ioRename = io.rename ?? rename;
  const ioUnlink = io.unlink ?? unlink;

  const pre = await ioLstat(path);
  if (pre.isSymbolicLink() || !pre.isFile()) throw new Error("must be a regular file");

  const tmpPath = join(dirname(path), `.build.json.prepare-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  const mode = Number((original.stat.mode ?? 0o644n) & 0o777n) || 0o644;
  let tmpFh = await ioOpen(tmpPath, EXCL_STAGE_WRITE, mode);
  let tmpCreated = true;
  try {
    const bytes = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await tmpFh.write(bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
        throw new Error(`failed to write staged build.json: ${tmpPath}`);
      }
      offset += bytesWritten;
    }
    const toClose = tmpFh;
    tmpFh = null;
    await toClose.close();

    await verifyBuildFileUnchanged(path, original, ioLstat, ioOpen);
    await ioRename(tmpPath, path);
    tmpCreated = false;
  } catch (err) {
    if (tmpFh) await tmpFh.close().catch(() => {});
    if (tmpCreated) await ioUnlink(tmpPath).catch(() => {});
    throw err;
  }
}
const readJson = async (path, maxBytes) => parseStrictJson(utf8.decode(await readRegularFile(path, maxBytes)));

const EXTENSION = /^KHR_(?:materials_[a-z_]+|texture_transform|lights_punctual)$/;

/** Text hidden inside a model file: links and credits of another author, or an extension that could do more than draw. */
export function glbErrors(glb) {
  const info = inspectGlb(glb);
  const gltf = parseStrictJson(utf8.decode(glb.subarray(20, 20 + glb.readUInt32LE(12))));
  const errors = [];
  for (const ext of new Set([...(gltf.extensionsUsed ?? []), ...(gltf.extensionsRequired ?? [])]))
    if (!EXTENSION.test(ext)) errors.push("uses a model extension that isn't on the allowed list");
  const scan = (value) => {
    if (typeof value === "string") {
      const found = blockedText(value);
      if (found) errors.push(`holds ${found} inside the model file`);
    } else if (Array.isArray(value)) {
      value.forEach(scan);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        scan(k);
        scan(v);
      }
    }
  };
  scan(gltf);
  return { info, errors: [...new Set(errors)] };
}

/** Everything wrong with one build folder. */
export async function buildDirErrors(dir) {
  const errors = [];
  const id = resolve(dir).split(/[\\/]/).at(-1);
  let build;
  try {
    build = await readJson(join(dir, "build.json"), MAX_BUILD_BYTES);
  } catch (error) {
    return [`${id}/build.json: ${error.message}`];
  }
  errors.push(...buildErrors(build));
  if (build?.id !== id) errors.push("id must be the folder's name");
  const text = JSON.stringify(build);
  if (labelledKey(text) || SECRET_PATTERNS.some((pattern) => pattern.test(text))) errors.push("looks like it holds a key or password");
  for (const field of ["title", "made_by", "summary", "source"]) {
    const disguise = typeof build?.[field] === "string" ? nameDisguise(build[field]) : null;
    if (disguise) errors.push(`${field} must not ${disguise}`);
  }
  const files = (Array.isArray(build?.models) ? build.models : []).filter((m) => typeof m?.file === "string");
  const expected = new Set(["build.json", ...files.map((m) => m.file), ...REQUIRED_PREVIEWS]);
  const present = await readdir(dir);
  for (const name of present) if (!expected.has(name)) errors.push("the folder holds a file that isn't part of the build");
  for (const model of files) {
    try {
      const glb = await readRegularFile(join(dir, model.file), MAX_GLB_BYTES);
      if (glb.byteLength !== model.bytes || createHash("sha256").update(glb).digest("hex") !== model.sha256) errors.push(`${model.id}: the file isn't the one described; run prepare`);
      const { info, errors: inside } = glbErrors(glb);
      if (info.tris !== model.tris) errors.push(`${model.id}: has ${info.tris} triangles, not ${model.tris}`);
      if (info.size_m.some((n, axis) => Math.abs(n - model.size_m?.[axis]) > Math.max(0.05, n * 0.05))) errors.push(`${model.id}: size_m doesn't match the file`);
      errors.push(...inside.map((line) => `${model.id}: ${line}`));
    } catch (error) {
      errors.push(`${model.id}: ${error.message}`);
    }
  }
  for (const name of REQUIRED_PREVIEWS) {
    if (!present.includes(name)) {
      if (files.length) errors.push(`${name} is missing; a build with new models needs both pictures`);
      continue;
    }
    try {
      const { width } = inspectPreviewImage(await readRegularFile(join(dir, name), MAX_PREVIEW_BYTES));
      if (width < MIN_PREVIEW_WIDTH) errors.push(`${name} must be at least ${MIN_PREVIEW_WIDTH} pixels wide`);
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  return errors.map((line) => `${id}: ${line}`);
}

/** Checks all builds and approvals. `waiting` lists builds whose exact version nobody has approved. */
export async function checkBuilds(ids = [], paths = PATHS) {
  for (const id of ids) assertBuildId(id);
  const found = (await readdir(paths.builds, { withFileTypes: true }).catch(() => [])).filter((e) => e.name !== "README.md");
  const names = ids.length ? ids : found.map((e) => e.name).sort();
  if (found.some((e) => !e.isDirectory())) return { errors: ["lattice/builds holds something that isn't a build folder"], names, waiting: [] };
  const errors = (await Promise.all(names.map((id) => buildDirErrors(join(paths.builds, id))))).flat();
  let approved = { builds: [] };
  try {
    approved = await readJson(paths.approved, 1024 * 1024);
    errors.push(...approvedListErrors(approved).map((line) => `approved-builds: ${line}`));
  } catch (error) {
    errors.push(`approved-builds: ${error.message}`);
  }
  if (errors.length) return { errors, names, waiting: [] };
  const maintainers = await maintainerHandles(paths);
  for (const entry of approved.builds)
    if (!maintainers.has(entry.approved_by.toLowerCase())) errors.push(`approved-builds: ${entry.id} is approved by someone who isn't in CODEOWNERS`);
  const waiting = [];
  for (const id of names) {
    const digest = await buildDigest(await readJson(join(paths.builds, id, "build.json"), MAX_BUILD_BYTES));
    const entry = approved.builds.find((b) => b.id === id);
    if (entry?.digest !== digest) waiting.push(entry ? `${id} changed after it was approved, so it needs a new approval` : `${id} waits for a maintainer's approval`);
  }
  for (const entry of approved.builds) if (!ids.length && !names.includes(entry.id)) errors.push(`approved-builds: ${entry.id} has no build folder`);
  return { errors, names, waiting };
}

async function maintainerHandles(paths) {
  const text = await readFile(paths.codeowners, "utf8");
  return new Set([...text.replace(/^#.*$/gm, "").matchAll(/@([A-Za-z0-9-]+)/g)].map((m) => m[1].toLowerCase()));
}

/** Save a build into its folder. An update has to come from the same maker and carry a higher rev. */
export async function addBuild(build, paths = PATHS) {
  const errors = buildErrors(build);
  if (errors.length) throw new Error(errors.join("\n"));
  const dir = join(paths.builds, build.id);
  const file = join(dir, "build.json");
  const old = await readJson(file, MAX_BUILD_BYTES).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (old && old.made_by !== build.made_by) throw new Error(`${build.id} belongs to another maker; give this build its own id`);
  if (old && old.rev >= build.rev) throw new Error(`${build.id} is already at rev ${old.rev}; an update needs a higher one`);
  await mkdir(dir, { recursive: true });
  await writeFile(file, pretty(build));
  return file;
}

/** Fill in what a model's .glb says about itself. */
export async function prepareBuild(id, paths = PATHS, io = {}) {
  assertBuildId(id);
  const ioLstat = io.lstat ?? lstat;
  const dir = join(paths.builds, id);
  const dirInfo = await ioLstat(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw new Error("build folder must be a regular directory");
  const buildPath = join(dir, "build.json");
  const pinnedBuild = await readPinnedRegularFile(buildPath, MAX_BUILD_BYTES, io);
  const build = parseStrictJson(utf8.decode(pinnedBuild.bytes));
  if (!build || typeof build !== "object" || Array.isArray(build) || !Array.isArray(build.models)) {
    throw new Error("build.json models must be an array");
  }
  for (const model of build.models) {
    if (!model || typeof model !== "object" || Array.isArray(model)) throw new Error("every model entry must be an object");
    if (!model.file) continue;
    if (typeof model.file !== "string" || !/^[a-z0-9][a-z0-9_-]{0,80}\.glb$/.test(model.file)) throw new Error("file must be a plain .glb file name");
    const glb = await readRegularFile(join(dir, model.file), MAX_GLB_BYTES, io);
    const info = inspectGlb(glb);
    if (info.tris <= 0) throw new Error(`${model.file} has no triangles`);
    Object.assign(model, {
      sha256: createHash("sha256").update(glb).digest("hex"), bytes: glb.byteLength, tris: info.tris,
      size_m: info.size_m.map((n) => Math.max(0.001, Math.round(n * 1000) / 1000)),
    });
  }
  await writeBuildFileIfUnchanged(buildPath, pinnedBuild, pretty(build), io);
}

/** Approve exactly the version in the folder. Any later edit has another digest and is not approved. */
export async function approveBuild(id, by, paths = PATHS, today = new Date().toISOString().slice(0, 10)) {
  assertBuildId(id);
  const errors = await buildDirErrors(join(paths.builds, id));
  if (errors.length) throw new Error(errors.join("\n"));
  if (!(await maintainerHandles(paths)).has(String(by).toLowerCase())) throw new Error("only a maintainer named in CODEOWNERS can approve");
  const build = await readJson(join(paths.builds, id, "build.json"), MAX_BUILD_BYTES);
  const list = await readJson(paths.approved, 1024 * 1024);
  const entry = { id, rev: build.rev, digest: await buildDigest(build), approved_by: by, approved_on: today };
  list.builds = [...list.builds.filter((b) => b.id !== id), entry].sort((a, b) => (a.id < b.id ? -1 : 1));
  await writeFile(paths.approved, JSON.stringify(list, null, 2) + "\n");
  return entry;
}

/** A room from above: pieces in their colours, lights as rings, the entrance at the bottom. */
export function floorPlan({ room }) {
  const s = 50;
  const X = (x) => ((x + ENVELOPE.half_x) * s).toFixed(1);
  const Z = (z) => ((z + ENVELOPE.half_z) * s).toFixed(1);
  const pieces = room.parts.map(([shape, x, , z, w, , d, turn, colour], i) =>
    `<g transform="translate(${X(x)} ${Z(z)}) rotate(${-turn})"><rect x="${(-w * s) / 2}" y="${(-d * s) / 2}" width="${w * s}" height="${d * s}" fill="${xmlEscape(colour)}" fill-opacity=".75" stroke="#111"/></g><text x="${X(x)}" y="${Z(z)}">${i} ${xmlEscape(shape)}</text>`);
  const lights = room.lights.map(([, x, , z, colour]) => `<circle cx="${X(x)}" cy="${Z(z)}" r="9" fill="none" stroke="${xmlEscape(colour)}" stroke-width="4"/>`);
  const [w, h] = [ENVELOPE.half_x * 2 * s, ENVELOPE.half_z * 2 * s];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" font-family="sans-serif" font-size="13" text-anchor="middle"><rect width="${w}" height="${h}" fill="#e8e8e8"/>${pieces.join("")}${lights.join("")}</svg>\n`;
}

async function main(argv) {
  const { values, positionals: [command, ...rest] } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      by: { type: "string" }, name: { type: "string" }, id: { type: "string" }, title: { type: "string" }, summary: { type: "string" },
      "made-by": { type: "string" }, source: { type: "string" }, license: { type: "string" }, "upload-ok": { type: "boolean" },
    },
  });
  if (command === "check") {
    const { errors, names, waiting } = await checkBuilds(rest);
    for (const line of waiting) console.log(`- ${line}`);
    if (errors.length) throw new Error(errors.map((line) => `✗ ${line}`).join("\n"));
    console.log(`✓ ${names.length} Lattice build(s) and the approvals are valid.`);
  } else if (command === "add" && rest[0]) {
    console.log(`Saved ${await addBuild(await readJson(rest[0], MAX_BUILD_BYTES))}`);
  } else if (command === "from-room" && rest[0]) {
    const saved = await readJson(rest[0], 1024 * 1024);
    const { interior, room_assets } = saved.data ?? saved;
    const build = buildFromInterior(interior, room_assets.assets, {
      name: values.name, id: values.id, title: values.title, summary: values.summary, made_by: values["made-by"],
      source: values.source, license: values.license, upload_ok: values["upload-ok"] === true,
    });
    console.log(`Saved ${await addBuild(build)}`);
  } else if (command === "prepare" && rest[0]) {
    await prepareBuild(rest[0]);
  } else if (command === "plan" && rest[0]) {
    assertBuildId(rest[0]);
    const errors = await buildDirErrors(join(PATHS.builds, rest[0]));
    if (errors.length) throw new Error(errors.join("\n"));
    process.stdout.write(floorPlan(await readJson(join(PATHS.builds, rest[0], "build.json"), MAX_BUILD_BYTES)));
  } else if (command === "approve" && rest[0]) {
    const entry = await approveBuild(rest[0], values.by);
    console.log(`Approved ${entry.id} rev ${entry.rev}, ${entry.digest}. Nothing has been sent to Lattice.`);
  } else throw new Error("use: builds.mjs check | add | from-room | prepare | plan | approve (see the top of the file)");
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
