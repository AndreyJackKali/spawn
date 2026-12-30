/**
 * Spawn.co HTTP API helpers for CDN asset upload and world publish.
 */

import type { Send } from "./requests";

export const DIRECT_UPLOAD_MAX = 4_000_000;

const toBody = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

async function errorDetail(res: Response): Promise<string> {
  const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").trim();
  return text ? `: ${text.slice(0, 180)}` : "";
}

export async function uploadSpawnAsset(
  origin: string,
  world: string,
  token: string,
  filename: string,
  bytes: Uint8Array,
  sha256: string,
  contentType = "model/gltf-binary",
  sourceName = filename,
  send: Send = fetch,
): Promise<string> {
  const base = origin.replace(/\/$/, "");
  const headers = { authorization: `Bearer ${token}` };
  const sourceHeader = { "x-spawn-source-name": encodeURIComponent(sourceName) };

  if (bytes.byteLength <= DIRECT_UPLOAD_MAX) {
    const res = await send(`${base}/api/sdk/v1/${world}/assets/${encodeURIComponent(filename)}`, {
      method: "PUT",
      headers: { ...headers, ...sourceHeader, "content-type": contentType, "x-content-sha256": sha256 },
      body: toBody(bytes),
    });
    if (!res.ok) {
      throw new Error(`Spawn asset PUT failed (${res.status}) for ${filename}${await errorDetail(res)}`);
    }
    const payload = (await res.json().catch(() => null)) as { name?: string; path?: string } | null;
    if (payload?.path) return payload.path;
    if (payload?.name) return `cdn/${payload.name}`;
    return `cdn/value.${sha256}.glb`;
  }

  const targetRes = await send(`${base}/api/sdk/v1/${world}/assets/upload-target`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ name: filename, sizeBytes: bytes.byteLength, sha256 }),
  });
  if (!targetRes.ok) {
    throw new Error(`Spawn upload-target failed (${targetRes.status}) for ${filename}${await errorDetail(targetRes)}`);
  }
  const target = (await targetRes.json()) as {
    status?: string;
    name?: string;
    path?: string;
    uploadUrl?: string;
    tempPath?: string;
    contentType?: string;
  };
  if (target.status === "exists" && (target.path || target.name)) {
    return target.path ?? `cdn/${target.name}`;
  }
  if (!target.uploadUrl || !target.tempPath) {
    throw new Error(`Spawn upload-target missing uploadUrl or tempPath for ${filename}`);
  }
  const putRes = await send(target.uploadUrl, {
    method: "PUT",
    headers: { "content-length": String(bytes.byteLength), "content-type": target.contentType ?? contentType },
    body: toBody(bytes),
  });
  if (!putRes.ok) {
    throw new Error(`Spawn signed upload PUT failed (${putRes.status}) for ${filename}${await errorDetail(putRes)}`);
  }
  const finalizeRes = await send(`${base}/api/sdk/v1/${world}/assets/${encodeURIComponent(filename)}`, {
    method: "PUT",
    headers: { ...headers, ...sourceHeader, "content-type": "application/json" },
    body: JSON.stringify({ tempPath: target.tempPath }),
  });
  if (!finalizeRes.ok) {
    throw new Error(`Spawn asset finalize PUT failed (${finalizeRes.status}) for ${filename}${await errorDetail(finalizeRes)}`);
  }
  const finalized = (await finalizeRes.json().catch(() => null)) as { name?: string; path?: string } | null;
  if (finalized?.path) return finalized.path;
  if (finalized?.name) return `cdn/${finalized.name}`;
  return target.path ?? (target.name ? `cdn/${target.name}` : `cdn/value.${sha256}.glb`);
}

export async function publishSpawnWorld(origin: string, world: string, token: string, send: Send = fetch): Promise<{ ok: boolean; status: number }> {
  const base = origin.replace(/\/$/, "");
  const res = await send(`${base}/api/sdk/v1/${world}/agent/verb/publish`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  return { ok: res.ok, status: res.status };
}
