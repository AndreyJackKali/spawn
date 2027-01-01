/**
 * Minimal pure-TypeScript Git Smart-HTTP client (node:crypto + node:zlib + fetch).
 * Supports single-commit shallow fetch of `refs/heads/main`, reading tree/blob objects
 * (including OFS_DELTA / REF_DELTA), creating updated blobs/trees/commit, and pushing
 * via `git-receive-pack` with packfile v2.
 */
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import type { Send } from "./requests";

export type GitObjType = "commit" | "tree" | "blob" | "tag";
export interface GitObject {
  type: GitObjType;
  data: Uint8Array;
}

const OBJ_TYPE_NUM: Record<GitObjType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };
const NUM_TO_TYPE: Record<number, GitObjType> = { 1: "commit", 2: "tree", 3: "blob", 4: "tag" };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function gitObjectSha(type: GitObjType, data: Uint8Array): string {
  const header = encoder.encode(`${type} ${data.byteLength}\0`);
  const hash = createHash("sha1");
  hash.update(header);
  hash.update(data);
  return hash.digest("hex");
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

export function pktLine(text: string): Uint8Array {
  const body = encoder.encode(text);
  const len = (body.byteLength + 4).toString(16).padStart(4, "0");
  return concatBytes([encoder.encode(len), body]);
}

export const FLUSH_PKT = encoder.encode("0000");

export function parsePktLines(buf: Uint8Array): Uint8Array[] {
  const lines: Uint8Array[] = [];
  let off = 0;
  while (off + 4 <= buf.byteLength) {
    const lenHex = decoder.decode(buf.subarray(off, off + 4));
    if (!/^[0-9a-f]{4}$/i.test(lenHex)) break;
    const len = parseInt(lenHex, 16);
    off += 4;
    if (len === 0 || len === 1 || len === 2) continue;
    if (len < 4 || off + len - 4 > buf.byteLength) break;
    lines.push(buf.subarray(off, off + len - 4));
    off += len - 4;
  }
  return lines;
}

function encodePackHeader(typeNum: number, size: number): Uint8Array {
  const out: number[] = [];
  let byte = (typeNum << 4) | (size & 0x0f);
  size = Math.floor(size / 16);
  while (size > 0) {
    out.push(byte | 0x80);
    byte = size & 0x7f;
    size = Math.floor(size / 128);
  }
  out.push(byte);
  return new Uint8Array(out);
}

/** Build a Git v2 packfile containing raw objects (commit, tree, blob). */
export function buildPackfile(objects: GitObject[]): Uint8Array {
  const header = new Uint8Array(12);
  header.set(encoder.encode("PACK"), 0);
  const view = new DataView(header.buffer);
  view.setUint32(4, 2, false);
  view.setUint32(8, objects.length, false);

  const chunks: Uint8Array[] = [header];
  for (const obj of objects) {
    chunks.push(encodePackHeader(OBJ_TYPE_NUM[obj.type], obj.data.byteLength));
    chunks.push(new Uint8Array(deflateSync(obj.data)));
  }
  const body = concatBytes(chunks);
  const sha = new Uint8Array(createHash("sha1").update(body).digest());
  return concatBytes([body, sha]);
}

function readVarInt(buf: Uint8Array, off: number): [number, number] {
  let result = 0;
  let shift = 0;
  while (off < buf.byteLength) {
    const b = buf[off++];
    result |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  return [result, off];
}

function applyGitDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  let off = 0;
  const [, o1] = readVarInt(delta, off);
  const [targetSize, o2] = readVarInt(delta, o1);
  off = o2;
  const out = new Uint8Array(targetSize);
  let outOff = 0;

  while (off < delta.byteLength) {
    const cmd = delta[off++];
    if (cmd & 0x80) {
      let cpOff = 0;
      let cpSize = 0;
      if (cmd & 0x01) cpOff |= delta[off++];
      if (cmd & 0x02) cpOff |= delta[off++] << 8;
      if (cmd & 0x04) cpOff |= delta[off++] << 16;
      if (cmd & 0x08) cpOff |= delta[off++] << 24;
      if (cmd & 0x10) cpSize |= delta[off++];
      if (cmd & 0x20) cpSize |= delta[off++] << 8;
      if (cmd & 0x40) cpSize |= delta[off++] << 16;
      if (cpSize === 0) cpSize = 0x10000;
      out.set(base.subarray(cpOff, cpOff + cpSize), outOff);
      outOff += cpSize;
    } else if (cmd > 0) {
      out.set(delta.subarray(off, off + cmd), outOff);
      off += cmd;
      outOff += cmd;
    } else {
      throw new Error("Invalid git delta opcode 0");
    }
  }
  return out.subarray(0, outOff);
}

/** Inflate one zlib stream from `buf` starting at `off`, returning `[data, nextOff]`. */
function inflateAt(buf: Uint8Array, off: number): [Uint8Array, number] {
  const res = inflateSync(buf.subarray(off), { info: true } as unknown as Parameters<typeof inflateSync>[1]) as unknown as {
    buffer: Uint8Array;
    engine: { bytesWritten: number };
  };
  return [new Uint8Array(res.buffer), off + res.engine.bytesWritten];
}

/** Unpack a Git v2 packfile into a map of sha1 -> GitObject. */
export function unpackPackfile(pack: Uint8Array): Map<string, GitObject> {
  if (pack.byteLength < 32 || decoder.decode(pack.subarray(0, 4)) !== "PACK") {
    throw new Error("Invalid PACK header");
  }
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const count = view.getUint32(8, false);
  const limit = pack.byteLength - 20;
  let off = 12;

  const byOffset = new Map<number, GitObject>();
  const bySha = new Map<string, GitObject>();
  const pendingRef: Array<{ baseSha: string; delta: Uint8Array }> = [];

  for (let i = 0; i < count; i++) {
    const startOff = off;
    let b = pack[off++];
    const typeNum = (b >>> 4) & 0x07;
    while (b & 0x80) {
      b = pack[off++];
    }

    if (typeNum >= 1 && typeNum <= 4) {
      const [data, nextOff] = inflateAt(pack, off);
      off = nextOff;
      const obj: GitObject = { type: NUM_TO_TYPE[typeNum], data };
      byOffset.set(startOff, obj);
      bySha.set(gitObjectSha(obj.type, obj.data), obj);
    } else if (typeNum === 6) {
      // OFS_DELTA
      let c = pack[off++];
      let backOff = c & 0x7f;
      while (c & 0x80) {
        c = pack[off++];
        backOff = ((backOff + 1) << 7) | (c & 0x7f);
      }
      const [delta, nextOff] = inflateAt(pack, off);
      off = nextOff;
      const base = byOffset.get(startOff - backOff);
      if (!base) throw new Error(`Missing OFS_DELTA base at offset ${startOff - backOff}`);
      const obj: GitObject = { type: base.type, data: applyGitDelta(base.data, delta) };
      byOffset.set(startOff, obj);
      bySha.set(gitObjectSha(obj.type, obj.data), obj);
    } else if (typeNum === 7) {
      // REF_DELTA
      const baseSha = bytesToHex(pack.subarray(off, off + 20));
      off += 20;
      const [delta, nextOff] = inflateAt(pack, off);
      off = nextOff;
      const base = bySha.get(baseSha);
      if (base) {
        const obj: GitObject = { type: base.type, data: applyGitDelta(base.data, delta) };
        byOffset.set(startOff, obj);
        bySha.set(gitObjectSha(obj.type, obj.data), obj);
      } else {
        pendingRef.push({ baseSha, delta });
      }
    } else {
      throw new Error(`Unsupported pack object type ${typeNum}`);
    }
    if (off > limit) throw new Error("Packfile truncated before checksum");
  }

  // Resolve out-of-order REF_DELTA objects if any.
  for (let pass = 0; pass < 4 && pendingRef.length > 0; pass++) {
    for (let i = pendingRef.length - 1; i >= 0; i--) {
      const p = pendingRef[i];
      const base = bySha.get(p.baseSha);
      if (base) {
        const obj: GitObject = { type: base.type, data: applyGitDelta(base.data, p.delta) };
        bySha.set(gitObjectSha(obj.type, obj.data), obj);
        pendingRef.splice(i, 1);
      }
    }
  }
  return bySha;
}

export interface TreeEntry {
  mode: string;
  name: string;
  sha: string;
}

export function parseTree(data: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  let off = 0;
  while (off < data.byteLength) {
    const sp = data.indexOf(0x20, off);
    const nul = data.indexOf(0x00, sp + 1);
    if (sp < 0 || nul < 0 || nul + 21 > data.byteLength) break;
    const mode = decoder.decode(data.subarray(off, sp));
    const name = decoder.decode(data.subarray(sp + 1, nul));
    const sha = bytesToHex(data.subarray(nul + 1, nul + 21));
    entries.push({ mode, name, sha });
    off = nul + 21;
  }
  return entries;
}

function gitTreeSortKey(e: TreeEntry): string {
  return e.mode === "40000" ? e.name + "/" : e.name;
}

export function buildTree(entries: TreeEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => {
    const ka = gitTreeSortKey(a);
    const kb = gitTreeSortKey(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return concatBytes(
    sorted.map((e) => concatBytes([encoder.encode(`${e.mode} ${e.name}\0`), hexToBytes(e.sha)])),
  );
}

export function parseCommitTree(commitData: Uint8Array): string {
  const text = decoder.decode(commitData);
  const m = /^tree ([0-9a-f]{40})$/m.exec(text);
  if (!m) throw new Error("Commit missing tree line");
  return m[1];
}

export function buildCommit(treeSha: string, parentSha: string, message: string, nowSec = Math.floor(Date.now() / 1000)): Uint8Array {
  const who = `SPAWN Lattice Sync <lattice-sync@spawnbackrooms.com> ${nowSec} +0000`;
  const text = `tree ${treeSha}\nparent ${parentSha}\nauthor ${who}\ncommitter ${who}\n\n${message}\n`;
  return encoder.encode(text);
}

export function authHeaders(gitAuth?: string): Record<string, string> {
  return gitAuth ? { authorization: gitAuth } : {};
}

export async function discoverMainRef(gitUrl: string, service: "git-upload-pack" | "git-receive-pack", gitAuth?: string, send: Send = fetch): Promise<string | null> {
  const url = `${gitUrl.replace(/\/$/, "")}/info/refs?service=${service}`;
  const res = await send(url, { headers: authHeaders(gitAuth) });
  if (!res.ok) throw new Error(`Git info/refs (${service}) failed: HTTP ${res.status}`);
  const lines = parsePktLines(new Uint8Array(await res.arrayBuffer()));
  for (const raw of lines) {
    const line = decoder.decode(raw).split("\0")[0].trim();
    const m = /^([0-9a-f]{40})\s+refs\/heads\/main$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

const toBody = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

/** Shallow-fetch `commitSha` (depth 1) and return all unpacked Git objects. */
export async function fetchShallowObjects(gitUrl: string, commitSha: string, gitAuth?: string, send: Send = fetch): Promise<Map<string, GitObject>> {
  const reqBody = concatBytes([
    pktLine(`want ${commitSha} side-band-64k ofs-delta\n`),
    pktLine("deepen 1\n"),
    FLUSH_PKT,
    pktLine("done\n"),
  ]);
  const res = await send(`${gitUrl.replace(/\/$/, "")}/git-upload-pack`, {
    method: "POST",
    headers: {
      ...authHeaders(gitAuth),
      "content-type": "application/x-git-upload-pack-request",
    },
    body: toBody(reqBody),
  });
  if (!res.ok) throw new Error(`git-upload-pack failed: HTTP ${res.status}`);
  const lines = parsePktLines(new Uint8Array(await res.arrayBuffer()));
  const packParts: Uint8Array[] = [];
  for (const line of lines) {
    if (line.byteLength > 1 && line[0] === 1) {
      packParts.push(line.subarray(1));
    }
  }
  if (packParts.length === 0) throw new Error("git-upload-pack returned empty pack stream");
  return unpackPackfile(concatBytes(packParts));
}

/** Push a packfile updating `refs/heads/main` from `oldSha` to `newSha`. */
export async function pushMainPack(gitUrl: string, oldSha: string, newSha: string, pack: Uint8Array, gitAuth?: string, send: Send = fetch): Promise<string> {
  const cmd = pktLine(`${oldSha} ${newSha} refs/heads/main\0report-status\n`);
  const body = concatBytes([cmd, FLUSH_PKT, pack]);
  const res = await send(`${gitUrl.replace(/\/$/, "")}/git-receive-pack`, {
    method: "POST",
    headers: {
      ...authHeaders(gitAuth),
      "content-type": "application/x-git-receive-pack-request",
    },
    body: toBody(body),
  });
  if (!res.ok) throw new Error(`git-receive-pack failed: HTTP ${res.status}`);
  const text = parsePktLines(new Uint8Array(await res.arrayBuffer()))
    .map((l) => decoder.decode(l))
    .join("");
  if (text.includes("unpack ") && !text.includes("unpack ok")) {
    throw new Error(`git-receive-pack unpack failed: ${text.slice(0, 240)}`);
  }
  if (text.includes("ng refs/heads/main")) {
    throw new Error(`git-receive-pack rejected ref update: ${text.slice(0, 240)}`);
  }
  return text;
}
