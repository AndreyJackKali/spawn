import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCommit,
  buildPackfile,
  buildTree,
  gitObjectSha,
  parseCommitTree,
  parseTree,
  pktLine,
  unpackPackfile,
  type GitObject,
  FLUSH_PKT,
} from "../src/git-http";
import { encodeGlb, formatYardIndex, parseYardIndex, YARD_RULES, type YardIndexEntry } from "../src/glb";
import worker from "../src/index";
import { RequestBudget, RUN_REQUESTS } from "../src/requests";
import { downloadShared, syncCatalogToWorld } from "../src/sync";
import type { Game } from "../src/game-repo";
import { readSkips, SKIPS_FILE } from "../src/sync-skips";
import { uploadSpawnAsset } from "../src/spawn-api";
import { isAllowedSharedUrl, parseSharedCatalog, type SharedAsset } from "../src/shared-catalog";

const enc = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeFakeRepo(index: Record<string, YardIndexEntry> = {}) {
  const indexBlob = enc.encode(formatYardIndex(index));
  const indexSha = gitObjectSha("blob", indexBlob);
  const yardTree = buildTree([]);
  const yardSha = gitObjectSha("tree", yardTree);
  const rootTree = buildTree([
    { mode: "40000", name: "yard", sha: yardSha },
    { mode: "100644", name: "yardIndex.js", sha: indexSha },
  ]);
  const rootSha = gitObjectSha("tree", rootTree);
  const commit = buildCommit(rootSha, "0".repeat(40), "init", 1700000000);
  const commitSha = gitObjectSha("commit", commit);
  const pack = buildPackfile([
    { type: "blob", data: indexBlob },
    { type: "tree", data: yardTree },
    { type: "tree", data: rootTree },
    { type: "commit", data: commit },
  ]);
  return { commitSha, pack };
}

function makeSampleGlb(height = 1) {
  const pos = new Float32Array([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, height, -0.5, -0.5, height, -0.5]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const bin = new Uint8Array(pos.byteLength + idx.byteLength);
  bin.set(new Uint8Array(pos.buffer), 0);
  bin.set(new Uint8Array(idx.buffer), pos.byteLength);
  return encodeGlb(
    {
      asset: { version: "2.0" },
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength },
      ],
      accessors: [
        { count: 4, min: [-0.5, 0, -0.5], max: [0.5, height, -0.5] },
        { count: 6 },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
      materials: [
        {
          name: "screen",
          emissiveFactor: [1, 1, 1],
          emissiveTexture: { index: 0 },
          pbrMetallicRoughness: { baseColorFactor: [0, 0, 0, 1], roughnessFactor: 0.3 },
        },
      ],
      images: [{ bufferView: 0, mimeType: "image/png" }],
      textures: [{ source: 0 }],
    },
    bin,
  );
}

afterEach(() => vi.restoreAllMocks());

const toBody = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

describe("lattice-sync-worker", () => {
  it("protects POST /sync with constant-time bearer auth and serves /health", async () => {
    const env = { SYNC_SECRET: "top-secret-value" } as unknown as Parameters<typeof worker.fetch>[1];
    const health = await worker.fetch(new Request("https://worker.test/health"), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "spawn-lattice-sync" });

    const unauth = await worker.fetch(new Request("https://worker.test/sync", { method: "POST" }), env);
    expect(unauth.status).toBe(401);

    const wrong = await worker.fetch(
      new Request("https://worker.test/sync", { method: "POST", headers: { authorization: "Bearer wrong" } }),
      env,
    );
    expect(wrong.status).toBe(401);
  });

  it("imports missing PNG screen GLB, patches emissive->baseColor, pushes pack, and publishes", async () => {
    const repo = makeFakeRepo();
    const glb = makeSampleGlb();
    const sha = createHash("sha256").update(glb).digest("hex");
    let uploaded = false;
    let pushed = false;
    let published = false;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/catalog.json")) {
        return Response.json({ assets: [{ id: "new_screen", role: "part", sha256: sha, bytes: glb.byteLength }] });
      }
      if (url.includes("/info/refs?service=git-upload-pack")) {
        return new Response(toBody(concat([pktLine(`${repo.commitSha} refs/heads/main\0ofs-delta\n`), FLUSH_PKT])));
      }
      if (url.endsWith("/git-upload-pack")) {
        const sideband = new Uint8Array(repo.pack.byteLength + 1);
        sideband[0] = 1;
        sideband.set(repo.pack, 1);
        const len = (sideband.byteLength + 4).toString(16).padStart(4, "0");
        return new Response(toBody(concat([enc.encode(len), sideband, FLUSH_PKT])));
      }
      if (url.endsWith(`.glb`) && url.includes("spawnbackrooms.com")) {
        return new Response(toBody(glb), { status: 200 });
      }
      if (url.includes("/api/sdk/v1/a4373fcd-12ae-4dd2-be19-9056a7f45930/assets/")) {
        uploaded = true;
        return Response.json({ path: "cdn/value.patched.glb" });
      }
      if (url.endsWith("/git-receive-pack")) {
        pushed = true;
        return new Response(toBody(concat([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), FLUSH_PKT])));
      }
      if (url.endsWith("/agent/verb/publish")) {
        published = true;
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const report = await syncCatalogToWorld({
      CATALOG_URL: "https://spawnbackrooms.com/api/v1/spawn-bridge/assets/catalog.json",
      ASSET_BASE_URL: "https://spawnbackrooms.com/api/v1/spawn-bridge/assets/",
      SPAWN_ORIGIN: "https://www.spawn.co",
      SPAWN_WORLD: "a4373fcd-12ae-4dd2-be19-9056a7f45930",
      SPAWN_GIT_URL: "https://git.spawn.co/@backroom/lattice.git",
      AUTO_PUBLISH: "true",
      MAX_ASSETS_PER_RUN: "5",
      SPAWN_TOKEN: "tok_test",
    });

    expect(report.ok).toBe(true);
    expect(report.missing_count).toBe(1);
    expect(report.imported).toEqual([{ id: "new_screen", sha256: sha, cdn: "cdn/value.patched.glb", mats_patched: 1 }]);
    expect(report.published).toBe(true);
    expect(report.commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(uploaded && pushed && published).toBe(true);
  });

  it("uploads direct assets with x-spawn-source-name and finalizes >4 MB assets via uploadUrl + tempPath", async () => {
    const seen: Array<{ url: string; method: string; source?: string | null; body?: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seen.push({ url, method: init?.method ?? "GET", source: headers.get("x-spawn-source-name"), body: init?.body });
      if (url.endsWith("/assets/upload-target")) {
        return Response.json({ uploadUrl: "https://upload.test/signed", tempPath: "tmp/big.glb", contentType: "model/gltf-binary" });
      }
      if (url === "https://upload.test/signed") {
        return new Response("", { status: 200 });
      }
      if (url.includes("/assets/value.small.glb")) {
        return Response.json({ name: "value.small.glb" });
      }
      if (url.includes("/assets/value.big.glb")) {
        return Response.json({ name: "value.big.glb" });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const small = await uploadSpawnAsset(
      "https://www.spawn.co",
      "a4373fcd-12ae-4dd2-be19-9056a7f45930",
      "tok",
      "value.small.glb",
      new Uint8Array(128),
      "small",
      "model/gltf-binary",
      "sw_cutting_bay.glb",
    );
    expect(small).toBe("cdn/value.small.glb");
    expect(seen[0]?.source).toBe("sw_cutting_bay.glb");

    seen.length = 0;
    const big = await uploadSpawnAsset(
      "https://www.spawn.co",
      "a4373fcd-12ae-4dd2-be19-9056a7f45930",
      "tok",
      "value.big.glb",
      new Uint8Array(4_000_001),
      "big",
      "model/gltf-binary",
      "sw_exterior.glb",
    );
    expect(big).toBe("cdn/value.big.glb");
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://www.spawn.co/api/sdk/v1/a4373fcd-12ae-4dd2-be19-9056a7f45930/assets/upload-target",
      "PUT https://upload.test/signed",
      "PUT https://www.spawn.co/api/sdk/v1/a4373fcd-12ae-4dd2-be19-9056a7f45930/assets/value.big.glb",
    ]);
    expect(seen[2]?.source).toBe("sw_exterior.glb");
    expect(seen[2]?.body).toBe(JSON.stringify({ tempPath: "tmp/big.glb" }));
  });
});

const SHARED_URL = "https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/lattice/catalog/shared-assets.v1.json";
const BASE_ENV = {
  CATALOG_URL: "https://spawnbackrooms.com/api/v1/spawn-bridge/assets/catalog.json",
  ASSET_BASE_URL: "https://spawnbackrooms.com/api/v1/spawn-bridge/assets/",
  SPAWN_ORIGIN: "https://www.spawn.co",
  SPAWN_WORLD: "a4373fcd-12ae-4dd2-be19-9056a7f45930",
  SPAWN_GIT_URL: "https://git.spawn.co/@backroom/lattice.git",
  AUTO_PUBLISH: "false",
  MAX_ASSETS_PER_RUN: "5",
  SPAWN_TOKEN: "tok_test",
};

function sha(u: Uint8Array): string {
  return createHash("sha256").update(u).digest("hex");
}

function sharedEntry(id: string, glb: Uint8Array, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    room_id: "shared",
    use: "shared_catalog",
    role: "part",
    fallback_shape: "bench",
    sha256: sha(glb),
    bytes: glb.byteLength,
    tris: 2,
    license: "CC0-1.0",
    url: `https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/lattice/catalog/assets/${id}.glb`,
    ...extra,
  };
}

/**
 * Fake network for one sync run. `files` maps a full URL to the body served
 * there; anything else unknown throws so stray fetches fail the test.
 */
function mockNetwork(opts: {
  hosted: unknown[];
  shared?: unknown | Response;
  files: Record<string, Uint8Array | Response>;
  index?: Record<string, YardIndexEntry>;
}) {
  const repo = makeFakeRepo(opts.index ?? {});
  const fetched: string[] = [];
  const uploads: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetched.push(url);
    if (url === BASE_ENV.CATALOG_URL) return Response.json({ assets: opts.hosted });
    if (url === SHARED_URL) {
      if (opts.shared instanceof Response) return opts.shared;
      return Response.json(opts.shared);
    }
    if (url.includes("/info/refs?service=git-upload-pack")) {
      return new Response(toBody(concat([pktLine(`${repo.commitSha} refs/heads/main\0ofs-delta\n`), FLUSH_PKT])));
    }
    if (url.endsWith("/git-upload-pack")) {
      const sideband = new Uint8Array(repo.pack.byteLength + 1);
      sideband[0] = 1;
      sideband.set(repo.pack, 1);
      const len = (sideband.byteLength + 4).toString(16).padStart(4, "0");
      return new Response(toBody(concat([enc.encode(len), sideband, FLUSH_PKT])));
    }
    if (url in opts.files) {
      const body = opts.files[url];
      return body instanceof Response ? body : new Response(toBody(body), { status: 200 });
    }
    if (url.includes("/api/sdk/v1/a4373fcd-12ae-4dd2-be19-9056a7f45930/assets/")) {
      const source = new Headers(init?.headers).get("x-spawn-source-name") ?? "";
      uploads.push(decodeURIComponent(source));
      return Response.json({ path: `cdn/${source}` });
    }
    if (url.endsWith("/git-receive-pack")) {
      return new Response(toBody(concat([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), FLUSH_PKT])));
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  return { fetched, uploads };
}

describe("shared catalog (lattice/catalog/shared-assets.v1.json)", () => {
  it("accepts only https binary URLs on approved hosts", () => {
    expect(isAllowedSharedUrl("https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/a.glb")).toBe(true);
    expect(isAllowedSharedUrl("https://github.com/Spawn-Backrooms/spawn/raw/main/a.glb")).toBe(true);
    expect(isAllowedSharedUrl("https://spawnbackrooms.com/api/v1/spawn-bridge/assets/x.glb")).toBe(true);
    expect(isAllowedSharedUrl("http://spawnbackrooms.com/x.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://raw.githubusercontent.com/someone-else/spawn/main/a.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://spawnbackrooms.com.evil.test/x.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://user:pw@spawnbackrooms.com/x.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://spawnbackrooms.com/x.glb?token=1")).toBe(false);
    expect(isAllowedSharedUrl("not a url")).toBe(false);
    expect(isAllowedSharedUrl("https://github.com/Spawn-Backrooms/%2e%2e/other/repo/raw/main/a.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://raw.githubusercontent.com/Spawn-Backrooms/%2E%2E/other/repo/main/a.glb")).toBe(false);
    expect(isAllowedSharedUrl("https://raw.githubusercontent.com/Spawn-Backrooms/spawn%2f..%2fother/main/a.glb")).toBe(false);
  });

  it("rejects a document with the wrong schema or no assets array", () => {
    expect(() => parseSharedCatalog({ schema_version: "v0", assets: [] })).toThrow(/schema_version/);
    expect(() => parseSharedCatalog({ schema_version: "spawn.lattice.shared-catalog.v1" })).toThrow(/assets/);
    expect(() => parseSharedCatalog([])).toThrow(/object/);
    expect(parseSharedCatalog({ schema_version: "spawn.lattice.shared-catalog.v1", assets: [] })).toEqual({ assets: [], skipped: [] });
  });

  it("merges approved shared entries with the hosted catalog and imports both", async () => {
    const hostedGlb = makeSampleGlb(1);
    const sharedGlb = makeSampleGlb(2);
    const shared = sharedEntry("lamp_pendant_a", sharedGlb);
    const net = mockNetwork({
      hosted: [{ id: "hosted_desk", role: "part", sha256: sha(hostedGlb), bytes: hostedGlb.byteLength }],
      shared: { schema_version: "spawn.lattice.shared-catalog.v1", assets: [shared] },
      files: {
        [`${BASE_ENV.ASSET_BASE_URL}${sha(hostedGlb)}.glb`]: hostedGlb,
        [shared.url]: sharedGlb,
      },
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL });

    expect(report.catalog_count).toBe(1);
    expect(report.shared_catalog_count).toBe(1);
    expect(report.shared_catalog_error).toBeNull();
    expect(report.missing_count).toBe(2);
    expect(report.imported.map((i) => i.id)).toEqual(["hosted_desk", "lamp_pendant_a"]);
    expect(report.skipped).toEqual([]);
    expect(net.fetched).toContain(shared.url);
    expect(net.uploads).toEqual(["hosted_desk.glb", "lamp_pendant_a.glb"]);
    expect(report.published).toBe(false);
    expect(report.commit_sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("dedupes shared entries by sha256 against the hosted catalog and yardIndex", async () => {
    const hostedGlb = makeSampleGlb(1);
    const indexedGlb = makeSampleGlb(3);
    const net = mockNetwork({
      hosted: [{ id: "hosted_desk", role: "part", sha256: sha(hostedGlb), bytes: hostedGlb.byteLength }],
      shared: {
        schema_version: "spawn.lattice.shared-catalog.v1",
        assets: [sharedEntry("same_as_hosted", hostedGlb), sharedEntry("already_indexed", indexedGlb)],
      },
      index: {
        [sha(indexedGlb)]: { bytes: indexedGlb.byteLength, role: "part", models: [{ prop: "yard/already_indexed", path: "cdn/x.glb", x: 0, y: 0, z: 0, h: 1, tris: 2 }] },
      },
      files: { [`${BASE_ENV.ASSET_BASE_URL}${sha(hostedGlb)}.glb`]: hostedGlb },
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL });

    expect(report.shared_catalog_count).toBe(2);
    expect(report.shared_duplicate_count).toBe(1);
    expect(report.missing_count).toBe(1);
    expect(report.imported.map((i) => i.id)).toEqual(["hosted_desk"]);
    expect(net.uploads).toEqual(["hosted_desk.glb"]);
    expect(net.fetched.filter((u) => u.includes("raw.githubusercontent.com") && u.endsWith(".glb"))).toEqual([]);
  });

  it("records malformed, unavailable and tampered shared entries in report.skipped and keeps syncing", async () => {
    const hostedGlb = makeSampleGlb(1);
    const goodGlb = makeSampleGlb(2);
    const goneGlb = makeSampleGlb(4);
    const tamperedGlb = makeSampleGlb(5);
    const good = sharedEntry("good_stool", goodGlb);
    const gone = sharedEntry("gone_lamp", goneGlb);
    const tampered = sharedEntry("tampered_rug", tamperedGlb);
    const conflict = sharedEntry("hosted_desk", makeSampleGlb(6));
    const net = mockNetwork({
      hosted: [{ id: "hosted_desk", role: "part", sha256: sha(hostedGlb), bytes: hostedGlb.byteLength }],
      shared: {
        schema_version: "spawn.lattice.shared-catalog.v1",
        assets: [
          good,
          { ...sharedEntry("no_url", makeSampleGlb(7)), url: undefined },
          sharedEntry("plain_http", makeSampleGlb(8), { url: "http://spawnbackrooms.com/x.glb" }),
          sharedEntry("off_org", makeSampleGlb(9), { url: "https://raw.githubusercontent.com/attacker/x/main/x.glb" }),
          sharedEntry("bad_sha", makeSampleGlb(10), { sha256: "NOT-A-HASH" }),
          sharedEntry("wrong_use", makeSampleGlb(11), { use: "maker_room" }),
          sharedEntry("huge", makeSampleGlb(12), { bytes: 7 * 1024 * 1024 }),
          sharedEntry("good_stool_again", goodGlb),
          "not an object",
          gone,
          tampered,
          conflict,
        ],
      },
      files: {
        [`${BASE_ENV.ASSET_BASE_URL}${sha(hostedGlb)}.glb`]: hostedGlb,
        [good.url]: goodGlb,
        [gone.url]: new Response("missing", { status: 404 }),
        [tampered.url]: makeSampleGlb(99),
      },
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL, MAX_ASSETS_PER_RUN: "10" });

    expect(report.shared_catalog_error).toBeNull();
    expect(report.imported.map((i) => i.id)).toEqual(["hosted_desk", "good_stool"]);
    const reasons = Object.fromEntries(report.skipped.map((s) => [s.id || "(none)", s.reason]));
    expect(reasons).toEqual({
      no_url: "shared_url_missing",
      plain_http: "shared_url_rejected",
      off_org: "shared_url_rejected",
      bad_sha: "shared_invalid_sha256",
      wrong_use: "shared_invalid_use",
      huge: "shared_invalid_bytes",
      good_stool_again: "shared_duplicate_entry",
      "(none)": "shared_invalid_entry",
      hosted_desk: "shared_id_conflict",
      gone_lamp: "download_http_404",
      tampered_rug: "integrity_mismatch",
    });
    expect(report.skipped.every((s) => s.source === "shared")).toBe(true);
    expect(net.fetched).not.toContain("https://raw.githubusercontent.com/attacker/x/main/x.glb");
    expect(net.uploads).toEqual(["hosted_desk.glb", "good_stool.glb"]);
  });

  it("keeps the hosted sync running when the shared catalog is unavailable or malformed", async () => {
    const hostedGlb = makeSampleGlb(1);
    const hosted = [{ id: "hosted_desk", role: "part", sha256: sha(hostedGlb), bytes: hostedGlb.byteLength }];
    const files = { [`${BASE_ENV.ASSET_BASE_URL}${sha(hostedGlb)}.glb`]: hostedGlb };

    mockNetwork({ hosted, shared: new Response("down", { status: 503 }), files });
    const down = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL });
    expect(down.shared_catalog_error).toBe("shared catalog fetch failed: HTTP 503");
    expect(down.imported.map((i) => i.id)).toEqual(["hosted_desk"]);
    vi.restoreAllMocks();

    mockNetwork({ hosted, shared: new Response("{not json", { status: 200 }), files });
    const garbled = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL });
    expect(garbled.shared_catalog_error).toBe("shared catalog is not valid UTF-8 JSON");
    expect(garbled.imported.map((i) => i.id)).toEqual(["hosted_desk"]);
    vi.restoreAllMocks();

    mockNetwork({ hosted, shared: { schema_version: "wrong", assets: [] }, files });
    const wrongSchema = await syncCatalogToWorld({ ...BASE_ENV, SHARED_CATALOG_URL: SHARED_URL });
    expect(wrongSchema.shared_catalog_error).toMatch(/schema_version/);
    expect(wrongSchema.shared_catalog_count).toBe(0);
    vi.restoreAllMocks();

    const net = mockNetwork({ hosted, files });
    const unset = await syncCatalogToWorld(BASE_ENV, { dryRun: true });
    expect(unset.shared_catalog_error).toBeNull();
    expect(unset.shared_catalog_count).toBe(0);
    expect(net.fetched).not.toContain(SHARED_URL);
  });
});

describe("MAX_ASSETS_PER_RUN", () => {
  const hosted = (id: string, glb: Uint8Array) => ({ id, role: "part", sha256: sha(glb), bytes: glb.byteLength });
  const fileUrl = (glb: Uint8Array) => `${BASE_ENV.ASSET_BASE_URL}${sha(glb)}.glb`;

  it("reaches a usable asset behind as many skipped ones as the cap", async () => {
    const webp = [1, 2].map((n) =>
      encodeGlb({ asset: { version: "2.0" }, extensionsUsed: ["EXT_texture_webp"] }, new Uint8Array(4 * n)),
    );
    const good = makeSampleGlb(3);
    const net = mockNetwork({
      hosted: [hosted("webp_a", webp[0]!), hosted("webp_b", webp[1]!), hosted("desk", good)],
      files: Object.fromEntries([...webp, good].map((glb) => [fileUrl(glb), glb])),
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, MAX_ASSETS_PER_RUN: "2" });

    expect(report.skipped.map((s) => [s.id, s.reason])).toEqual([
      ["webp_a", "webp_requires_png_or_jpeg"],
      ["webp_b", "webp_requires_png_or_jpeg"],
    ]);
    expect(report.imported.map((i) => i.id)).toEqual(["desk"]);
    expect(net.uploads).toEqual(["desk.glb"]);
  });

  it("commits the earlier imports when a later hosted download or its body fails", async () => {
    const [first, gone, refused, cut, last] = [1, 2, 3, 4, 5].map((height) => makeSampleGlb(height)) as [
      Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array,
    ];
    const broken = new Response(new ReadableStream({ pull: (c) => c.error(new Error("connection reset")) }));
    mockNetwork({
      hosted: [hosted("first", first), hosted("gone", gone), hosted("refused", refused), hosted("cut", cut), hosted("last", last)],
      // "refused" has no file, so its fetch rejects.
      files: { [fileUrl(first)]: first, [fileUrl(gone)]: new Response(null, { status: 503 }), [fileUrl(cut)]: broken, [fileUrl(last)]: last },
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, MAX_ASSETS_PER_RUN: "2" });

    expect(report.imported.map((i) => i.id)).toEqual(["first", "last"]);
    expect(report.skipped.map((s) => [s.id, s.reason])).toEqual([
      ["gone", "download_http_503"],
      ["refused", "download_failed"],
      ["cut", "download_failed"],
    ]);
    expect(report.commit_sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("still imports no more than the cap, and downloads nothing after it", async () => {
    const glbs = [1, 2, 3].map((height) => makeSampleGlb(height));
    const net = mockNetwork({
      hosted: glbs.map((glb, i) => hosted(`part_${i}`, glb)),
      files: Object.fromEntries(glbs.map((glb) => [fileUrl(glb), glb])),
    });

    const report = await syncCatalogToWorld({ ...BASE_ENV, MAX_ASSETS_PER_RUN: "2" });

    expect(report.missing_count).toBe(3);
    expect(report.imported.map((i) => i.id)).toEqual(["part_0", "part_1"]);
    expect(net.fetched).not.toContain(fileUrl(glbs[2]!));
  });
});

describe("runs that follow each other", () => {
  const REQUEST_LIMIT = 50; // per run, on Cloudflare's free plan
  const webp = (n: number) => encodeGlb({ asset: { version: "2.0" }, extensionsUsed: ["EXT_texture_webp"] }, new Uint8Array(4 * n));

  /** A game that keeps what is pushed to it. A model in `down` answers 503, one in `noUpload` can't be uploaded, and `moved` says where a URL redirects to. */
  function liveGame(models: Array<[string, Uint8Array]>) {
    const objects = new Map<string, GitObject>();
    const add = (type: GitObject["type"], data: Uint8Array) => {
      const id = gitObjectSha(type, data);
      objects.set(id, { type, data });
      return id;
    };
    const index = add("blob", enc.encode(formatYardIndex({})));
    const root = add("tree", buildTree([{ mode: "100644", name: "yardIndex.js", sha: index }]));
    let main = add("commit", buildCommit(root, "0".repeat(40), "init", 1700000000));
    const state = { down: new Set<string>(), noUpload: new Set<string>(), moved: (_url: string): string | null => null, models, commits: 0, downloads: [] as string[], uploads: [] as string[], requests: 0 };
    const file = (name: string) => {
      const entry = parseTree(objects.get(parseCommitTree(objects.get(main)!.data))!.data).find((e) => e.name === name);
      return entry ? new TextDecoder().decode(objects.get(entry.sha)!.data) : null;
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      let url = String(input instanceof Request ? input.url : input);
      state.requests++;
      for (let to = state.moved(url); to; to = state.moved(url)) {
        if (init?.redirect === "manual") return new Response(null, { status: 302, headers: { location: to } });
        // What fetch does by itself: every hop is one more request.
        if (++state.requests > 1000) throw new Error("redirect loop");
        url = to;
      }
      if (url === BASE_ENV.CATALOG_URL) {
        return Response.json({ assets: state.models.map(([id, glb]) => ({ id, role: "part", sha256: sha(glb), bytes: glb.byteLength })) });
      }
      if (url.includes("/info/refs?")) return new Response(toBody(concat([pktLine(`${main} refs/heads/main\0ofs-delta\n`), FLUSH_PKT])));
      if (url.endsWith("/git-upload-pack")) {
        const chunk = concat([Uint8Array.of(1), buildPackfile([...objects.values()])]);
        return new Response(toBody(concat([enc.encode((chunk.length + 4).toString(16).padStart(4, "0")), chunk, FLUSH_PKT])));
      }
      if (url.endsWith("/git-receive-pack")) {
        const sent = new Uint8Array(init!.body as ArrayBuffer);
        const length = parseInt(new TextDecoder().decode(sent.subarray(0, 4)), 16);
        for (const [id, object] of unpackPackfile(sent.subarray(length + 4))) objects.set(id, object);
        main = new TextDecoder().decode(sent.subarray(4, length)).split(" ")[1]!;
        state.commits++;
        return new Response(toBody(concat([pktLine("unpack ok\n"), pktLine("ok refs/heads/main\n"), FLUSH_PKT])));
      }
      const model = state.models.find(([, glb]) => url === `${BASE_ENV.ASSET_BASE_URL}${sha(glb)}.glb` || url === `https://cdn.test/${sha(glb)}.glb`);
      if (model) {
        state.downloads.push(model[0]);
        return state.down.has(model[0]) ? new Response(null, { status: 503 }) : new Response(toBody(model[1]));
      }
      if (url.includes("/assets/value.")) {
        const name = decodeURIComponent(new Headers(init?.headers).get("x-spawn-source-name") ?? "").replace(".glb", "");
        if (state.noUpload.has(name)) return new Response("no", { status: 500 });
        state.uploads.push(name);
        return Response.json({ path: `cdn/${name}.glb` });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    const run = async () => {
      state.requests = 0;
      state.downloads = [];
      const report = await syncCatalogToWorld(BASE_ENV);
      expect(state.requests).toBeLessThanOrEqual(REQUEST_LIMIT);
      return report;
    };
    return { state, file, run, indexed: () => Object.keys(parseYardIndex(file("yardIndex.js")!)) };
  }
  const refused = (count: number) => Array.from({ length: count }, (_, i): [string, Uint8Array] => [`webp_${i}`, webp(i + 1)]);

  it("gets past more refused assets than one run may try, and imports the one behind them once", async () => {
    const desk = makeSampleGlb(1);
    const game = liveGame([...refused(60), ["desk", desk]]);

    const first = await game.run();
    expect(first.imported).toEqual([]);
    expect(game.state.downloads.length).toBeLessThan(60);
    const second = await game.run();
    expect(second.imported.map((i) => i.id)).toEqual(["desk"]);
    expect(second.skipped).toHaveLength(60);
    expect(game.indexed()).toEqual([sha(desk)]);

    const commits = game.state.commits;
    const third = await game.run();
    expect(third.skipped).toHaveLength(60);
    expect(game.state.downloads).toEqual([]);
    expect(game.state.commits).toBe(commits);
    expect(game.state.uploads).toEqual(["desk"]);
  });

  it("gets past more failing downloads than one run may try, and tries those again later", async () => {
    const lost = Array.from({ length: 60 }, (_, i): [string, Uint8Array] => [`lost_${i}`, makeSampleGlb(i + 2)]);
    const game = liveGame([...lost, ["desk", makeSampleGlb(1)]]);
    for (const [id] of lost) game.state.down.add(id);

    await game.run();
    expect((await game.run()).imported.map((i) => i.id)).toEqual(["desk"]);

    game.state.down.delete("lost_7");
    const later = [...(await game.run()).imported, ...(await game.run()).imported];
    expect(later.map((i) => i.id)).toEqual(["lost_7"]);
  });

  it("adds no commit while the same few downloads keep failing", async () => {
    const game = liveGame([["lost_a", makeSampleGlb(2)], ["lost_b", makeSampleGlb(3)]]);
    game.state.down.add("lost_a").add("lost_b");
    await game.run();
    expect(game.state.commits).toBe(1);
    await game.run();
    expect(game.state.downloads).toEqual(["lost_a", "lost_b"]);
    expect(game.state.commits).toBe(1);
  });

  it("commits the other imports when one upload fails, and reports an error when all of them do", async () => {
    const game = liveGame([["a", makeSampleGlb(1)], ["b", makeSampleGlb(2)], ["c", makeSampleGlb(3)]]);
    game.state.noUpload.add("b");
    const report = await game.run();
    expect(report.imported.map((i) => i.id)).toEqual(["a", "c"]);
    expect(report.skipped.map((s) => [s.id, s.reason])).toEqual([["b", "upload_failed"]]);
    expect(game.indexed()).toHaveLength(2);

    await expect(syncCatalogToWorld(BASE_ENV)).rejects.toThrow(/asset PUT failed \(500\)/);
    game.state.noUpload.clear();
    expect((await game.run()).imported.map((i) => i.id)).toEqual(["b"]);
  });

  it("counts redirects, and still saves its progress and gets to the last asset", async () => {
    const game = liveGame([...refused(60), ["desk", makeSampleGlb(1)]]);
    game.state.moved = (url) => (url.startsWith(BASE_ENV.ASSET_BASE_URL) && url.endsWith(".glb") ? `https://cdn.test/${url.split("/").pop()}` : null);
    const remembered = () => Object.keys(JSON.parse(game.file(SKIPS_FILE)!).rejected).length;

    expect((await game.run()).imported).toEqual([]);
    const first = remembered();
    expect(first).toBeGreaterThan(0);
    await game.run();
    expect(remembered()).toBeGreaterThan(first);
    const later = [...(await game.run()).imported, ...(await game.run()).imported];
    expect(later.map((i) => i.id)).toEqual(["desk"]);
    expect(remembered()).toBe(60);
  });

  it("skips a download that redirects too often or away from https, and sends no upload to another address", async () => {
    const [loop, plain, desk] = [makeSampleGlb(2), makeSampleGlb(3), makeSampleGlb(1)];
    const game = liveGame([["loop", loop], ["plain", plain], ["desk", desk]]);
    game.state.moved = (url) => (url.includes(sha(loop)) ? url : url.includes(sha(plain)) ? `http://cdn.test/${sha(plain)}.glb` : null);
    const report = await game.run();
    expect(report.imported.map((i) => i.id)).toEqual(["desk"]);
    expect(report.skipped.map((s) => [s.id, s.reason])).toEqual([["loop", "download_http_302"], ["plain", "download_http_302"]]);

    game.state.models = [["lamp", makeSampleGlb(4)]];
    game.state.moved = (url) => (url.includes("/assets/value.") ? "https://elsewhere.test/assets/value.x" : null);
    await expect(game.run()).rejects.toThrow(/asset PUT failed \(302\)/);
    expect(game.state.uploads).toEqual(["desk"]);
  });

  it("clears what it remembers when the catalog is empty, but not in a dry run", async () => {
    const game = liveGame(refused(3));
    await game.run();
    game.state.models = [];
    await syncCatalogToWorld(BASE_ENV, { dryRun: true });
    expect(game.state.commits).toBe(1);
    await game.run();
    expect(JSON.parse(game.file(SKIPS_FILE)!)).toEqual({ rules: YARD_RULES, rejected: {}, retry: [] });
    await game.run();
    expect(game.state.commits).toBe(2);
  });

  it("follows a shared download only to approved addresses", async () => {
    const [good, bad] = [makeSampleGlb(5), makeSampleGlb(6)];
    const from = (id: string) => `https://github.com/Spawn-Backrooms/spawn/raw/main/${id}.glb`;
    const raw = "https://raw.githubusercontent.com/Spawn-Backrooms/spawn/main/good.glb";
    const requests = new RequestBudget();
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      seen.push(url);
      if (url === raw) return new Response(toBody(good));
      return new Response(null, { status: 302, headers: { location: url === from("good") ? raw : "https://raw.githubusercontent.com/attacker/x/main/x.glb" } });
    });
    const asset = (id: string, glb: Uint8Array) => ({ ...sharedEntry(id, glb), url: from(id) }) as SharedAsset;
    expect(await downloadShared(requests, asset("good", good))).toEqual(good);
    expect(await downloadShared(requests, asset("bad", bad))).toBe("shared_url_rejected");
    expect(seen).toEqual([from("good"), raw, from("bad")]);
    expect(requests.left).toBe(RUN_REQUESTS - 3);
  });

  it("forgets assets that left the catalog, and refusals made under other rules", async () => {
    const game = liveGame(refused(3));
    await game.run();
    expect(JSON.parse(game.file(SKIPS_FILE)!)).toMatchObject({ rules: YARD_RULES, retry: [] });
    game.state.models = refused(1);
    game.state.models.push(["webp_new", webp(9)]);
    await game.run();
    expect(game.state.downloads).toEqual(["webp_new"]);
    expect(Object.keys(JSON.parse(game.file(SKIPS_FILE)!).rejected)).toEqual([sha(webp(1)), sha(webp(9))]);

    const read = (text: string | null) => readSkips({ read: () => text } as unknown as Game, YARD_RULES);
    const saved = JSON.stringify({ rules: YARD_RULES - 1, rejected: { x: "webp_requires_png_or_jpeg" }, retry: ["y"] });
    expect(read(saved)).toEqual({ rejected: {}, retry: ["y"] });
    for (const bad of [null, "", "[]", "{}", "{"]) expect(read(bad)).toEqual({ rejected: {}, retry: [] });
  });
});
