#!/usr/bin/env node
// Populate SHA-256, byte size, triangle count, and bounding-box size_m in a
// Lattice proposal's proposal.json directly from its .glb files, then validate.
// Zero dependencies (Node.js 24+).
//
//   node lattice/prepare.mjs <proposal-dir> [--dry-run]
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import {
  lstat as defaultLstat,
  open as defaultOpen,
  rename as defaultRename,
  unlink as defaultUnlink,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inspectGlb,
  MAX_GLB_BYTES,
  parseStrictJson,
  validateProposalDir,
} from "./check.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SAFE_REL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function round3(n) {
  if (n === 0) return 0.001;
  const rounded = Math.round(n * 1000) / 1000;
  // Keep thin dimensions positive so the prepared size_m passes validation.
  return n > 0 && rounded === 0 ? n : rounded;
}

const NOFOLLOW_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const EXCL_STAGE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0);

async function readPinnedRegularFile(path, maxBytes, io = {}) {
  const ioLstat = io.lstat ?? defaultLstat;
  const ioOpen = io.open ?? defaultOpen;
  const preInfo = await ioLstat(path);
  if (preInfo.isSymbolicLink()) throw new Error(`symbolic link not allowed: ${path}`);
  if (!preInfo.isFile()) throw new Error(`not a regular file: ${path}`);
  if (preInfo.size > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
  let fh;
  try {
    fh = await ioOpen(path, NOFOLLOW_READ_FLAGS);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error(`symbolic link not allowed: ${path}`);
    throw err;
  }
  try {
    const info = await fh.stat({ bigint: true });
    if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
    const expectedSize = Number(info.size);
    if (expectedSize > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
    const buf = Buffer.allocUnsafe(expectedSize + 1);
    let offset = 0;
    while (offset <= expectedSize) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw new Error(`file exceeds ${maxBytes} bytes: ${path}`);
    if (offset !== expectedSize) throw new Error(`file changed size while reading: ${path}`);
    return { bytes: buf.subarray(0, offset), stat: info };
  } finally {
    await fh.close();
  }
}

async function verifyOriginalUnchanged(path, original, ioLstat, ioOpen) {
  const preInfo = await ioLstat(path);
  if (preInfo.isSymbolicLink()) throw new Error(`symbolic link not allowed: ${path}`);
  if (!preInfo.isFile()) throw new Error(`not a regular file: ${path}`);
  let fh;
  try {
    fh = await ioOpen(path, NOFOLLOW_READ_FLAGS);
  } catch (err) {
    if (err?.code === "ELOOP") throw new Error(`symbolic link not allowed: ${path}`);
    throw err;
  }
  try {
    const info = await fh.stat({ bigint: true });
    if (!info.isFile()) throw new Error(`not a regular file: ${path}`);
    if (
      info.dev !== original.stat.dev ||
      info.ino !== original.stat.ino ||
      info.size !== original.stat.size ||
      info.mtimeNs !== original.stat.mtimeNs
    ) {
      throw new Error(`proposal changed while preparing: ${path}`);
    }
    const verifyBuf = Buffer.allocUnsafe(original.bytes.byteLength + 1);
    let readOffset = 0;
    while (readOffset <= original.bytes.byteLength) {
      const { bytesRead } = await fh.read(verifyBuf, readOffset, verifyBuf.length - readOffset, readOffset);
      if (bytesRead === 0) break;
      readOffset += bytesRead;
    }
    if (
      readOffset !== original.bytes.byteLength ||
      Buffer.compare(verifyBuf.subarray(0, readOffset), original.bytes) !== 0
    ) {
      throw new Error(`proposal changed while preparing: ${path}`);
    }
  } finally {
    await fh.close();
  }
}

async function writeRegularFileIfUnchanged(path, original, text, io = {}) {
  const ioLstat = io.lstat ?? defaultLstat;
  const ioOpen = io.open ?? defaultOpen;
  const ioRename = io.rename ?? defaultRename;
  const ioUnlink = io.unlink ?? defaultUnlink;

  // Fail fast before staging if destination is no longer a regular file.
  const preInfo = await ioLstat(path);
  if (preInfo.isSymbolicLink()) throw new Error(`symbolic link not allowed: ${path}`);
  if (!preInfo.isFile()) throw new Error(`not a regular file: ${path}`);

  const tmpPath = join(
    dirname(path),
    `.proposal.json.prepare-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  const mode = Number((original.stat.mode ?? 0o644n) & 0o777n) || 0o644;

  let tmpFh = await ioOpen(tmpPath, EXCL_STAGE_FLAGS, mode);
  let tmpCreated = true;
  try {
    const bytes = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await tmpFh.write(bytes, offset, bytes.length - offset, offset);
      if (!Number.isInteger(bytesWritten) || bytesWritten <= 0) {
        throw new Error(`failed to write staged output: ${tmpPath}`);
      }
      offset += bytesWritten;
    }
    const fhToClose = tmpFh;
    tmpFh = null;
    await fhToClose.close();

    // Recheck the original proposal version right before publishing the staged file.
    await verifyOriginalUnchanged(path, original, ioLstat, ioOpen);

    await ioRename(tmpPath, path);
    tmpCreated = false;
  } catch (err) {
    if (tmpFh) {
      await tmpFh.close().catch(() => {});
    }
    if (tmpCreated) {
      await ioUnlink(tmpPath).catch(() => {});
    }
    throw err;
  }
}

/**
 * Inspect each asset GLB in a proposal directory and update sha256, bytes,
 * tris, and size_m in proposal.json. Returns the updated proposal and summary.
 */
export async function prepareProposalDir(
  dirPath,
  {
    dryRun = false,
    io = {
      lstat: defaultLstat,
      open: defaultOpen,
      rename: defaultRename,
      unlink: defaultUnlink,
    },
  } = {},
) {
  const ioLstat = io.lstat ?? defaultLstat;
  const dirInfo = await ioLstat(dirPath);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`must be a regular directory (not a symlink): ${dirPath}`);
  }

  const proposalPath = join(dirPath, "proposal.json");
  const pinnedProposal = await readPinnedRegularFile(proposalPath, 256 * 1024, io);
  const proposal = parseStrictJson(utf8.decode(pinnedProposal.bytes));
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    throw new Error("proposal.json root must be a JSON object");
  }
  if (!Array.isArray(proposal.assets) || proposal.assets.length === 0) {
    throw new Error("proposal.json assets must be a non-empty array");
  }

  const updates = [];
  for (let i = 0; i < proposal.assets.length; i++) {
    const asset = proposal.assets[i];
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
      throw new Error(`assets[${i}] must be an object`);
    }
    if (typeof asset.file !== "string" || !SAFE_REL_FILE.test(asset.file) || !asset.file.endsWith(".glb")) {
      throw new Error(`assets[${i}].file must be a relative .glb filename without path separators`);
    }
    const { bytes: glbBuf } = await readPinnedRegularFile(join(dirPath, asset.file), MAX_GLB_BYTES, io);
    const info = inspectGlb(glbBuf);
    if (info.tris <= 0) {
      throw new Error(`assets[${i}] (${asset.file}) has no triangles`);
    }
    const sha256 = createHash("sha256").update(glbBuf).digest("hex");
    const sizeM = info.size_m.map(round3);

    asset.sha256 = sha256;
    asset.bytes = glbBuf.byteLength;
    asset.tris = info.tris;
    asset.size_m = sizeM;

    updates.push({
      id: asset.id ?? `assets[${i}]`,
      file: asset.file,
      sha256,
      bytes: glbBuf.byteLength,
      tris: info.tris,
      size_m: sizeM,
    });
  }

  if (!dryRun) {
    await writeRegularFileIfUnchanged(proposalPath, pinnedProposal, JSON.stringify(proposal, null, 2) + "\n", io);
  }

  return { proposal, updates, dryRun };
}

export async function main(argv) {
  const dryRun = argv.includes("--dry-run");
  const args = argv.filter((a) => a !== "--dry-run");
  if (args.length !== 1 || args[0].startsWith("-")) {
    console.error("Usage: node lattice/prepare.mjs <proposal-dir> [--dry-run]");
    process.exitCode = 1;
    return;
  }

  const dirPath = resolve(args[0]);
  try {
    const result = await prepareProposalDir(dirPath, { dryRun });
    for (const u of result.updates) {
      const prefix = dryRun ? "[dry-run] " : "";
      console.log(`${prefix}${u.file}: ${u.bytes} bytes, ${u.tris} tris, size_m=[${u.size_m.join(", ")}], sha256=${u.sha256}`);
    }
    if (dryRun) {
      console.log(`Dry run complete for ${dirPath}; proposal.json was not modified.`);
      return;
    }
    const errors = await validateProposalDir(dirPath);
    if (errors.length > 0) {
      console.error(`Updated proposal.json, but ${errors.length} validation error(s) remain:`);
      for (const err of errors) console.error(`✗ ${err}`);
      process.exitCode = 1;
      return;
    }
    console.log(`✓ Prepared and validated ${dirPath}`);
  } catch (err) {
    console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

const isEntry = process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
if (isEntry) {
  await main(process.argv.slice(2));
}
