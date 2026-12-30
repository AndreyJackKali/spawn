import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, symlinkSync, linkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { catalogueDigest, encodePublicBackroomCatalogue, projectBackroomCatalogue } from "./project-backroom-catalogue.mjs";

const published = JSON.parse(readFileSync(new URL("../catalogue/backroom-manifests.v1.json", import.meta.url), "utf8"));
function nativeFixture() {
  const { source_catalogue_sha256: ignored, ...native } = structuredClone(published);
  native.schema_version = "spawn.backroom-manifests.v1";
  native.manifests = native.manifests.map((m, index) => {
    const { source_manifest_sha256: original, manifest_sha256: previous, ...source } = m;
    source.schema_version = "spawn.backroom-manifest.v1";
    source.native_target_room_id = source.source_kind === "nativeTarget" ? "room_" + index.toString(16).padStart(32, "0") : null;
    return { ...source, manifest_sha256: catalogueDigest(source) };
  });
  return native;
}

test("deterministically removes all installation bindings and retains source/content digests", () => {
  const source = nativeFixture(), before = JSON.stringify(source), result = projectBackroomCatalogue(source);
  assert.equal(JSON.stringify(source), before);
  assert.equal(result.source_catalogue_sha256, catalogueDigest(source));
  assert.equal(result.manifests.length, 111);
  assert.doesNotMatch(JSON.stringify(result), /\broom_[a-f0-9]{32}\b/);
  for (let i = 0; i < result.manifests.length; i++) {
    const { manifest_sha256, ...m } = result.manifests[i];
    assert.equal(m.source_manifest_sha256, source.manifests[i].manifest_sha256);
    assert.equal(manifest_sha256, catalogueDigest(m));
  }
  assert.equal(encodePublicBackroomCatalogue(source), JSON.stringify(result, null, 2) + "\n");
});

test("rejects new private fields and corrupt source hashes before projection", () => {
  const extra = nativeFixture(); extra.manifests[0].operator = "unpublished";
  assert.throws(() => projectBackroomCatalogue(extra), /fields changed/);
  const nested = nativeFixture(); nested.manifests[0].services[0].private_endpoint = "unpublished";
  const { manifest_sha256, ...payload } = nested.manifests[0];
  nested.manifests[0].manifest_sha256 = catalogueDigest(payload);
  assert.throws(() => projectBackroomCatalogue(nested), /fields changed/);
  const corrupt = nativeFixture(); corrupt.manifests[0].custodian.persona += " changed";
  assert.throws(() => projectBackroomCatalogue(corrupt), /digest mismatch/);
  const duplicate = nativeFixture();
  duplicate.manifests[1] = structuredClone(duplicate.manifests[0]);
  assert.throws(() => projectBackroomCatalogue(duplicate), /Duplicate room or site/);
  const duplicateSite = nativeFixture();
  duplicateSite.manifests[1].site = duplicateSite.manifests[0].site;
  const { manifest_sha256: _stale, ...sitePayload } = duplicateSite.manifests[1];
  duplicateSite.manifests[1].manifest_sha256 = catalogueDigest(sitePayload);
  assert.throws(() => projectBackroomCatalogue(duplicateSite), /Duplicate room or site/);
});

test("rejects stage inputs naming no earlier stage in the same manifest", () => {
  // Each case is repinned with a recomputed manifest digest, so only the
  // input reference can refuse it: inputStepIds are the earlier stages a
  // stage consumes, so an unknown, self, later or repeated input is a
  // dependency no run of the published workflow can satisfy.
  for (const inputs of [["missing-stage"], null, "later", "repeated"]) {
    const source = nativeFixture();
    const manifest = source.manifests.find((m) => m.native_stages.length >= 2);
    const [first, second] = manifest.native_stages;
    if (inputs === null) first.inputStepIds = [first.id];
    else if (inputs === "later") first.inputStepIds = [second.id];
    else if (inputs === "repeated") second.inputStepIds = [first.id, first.id];
    else first.inputStepIds = inputs;
    const { manifest_sha256, ...payload } = manifest;
    manifest.manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(source), /Stage inputs must name earlier stages/);
  }
});

test("service verification must list every native stage in workflow order", () => {
  for (const [label, change, stageless = false] of [
    ["missing", (ids) => ids.slice(1)],
    ["unknown", (ids) => ["missing-stage", ...ids.slice(1)]],
    ["duplicate", (ids) => [ids[1], ...ids.slice(1)]],
    ["reordered", (ids) => ids.reverse()],
    ["not an array", (ids) => ids.join(",")],
    ["extra stage in a room without stages", () => ["extra"], true],
  ]) {
    const source = nativeFixture();
    const manifest = source.manifests.find((m) =>
      stageless ? m.native_stages.length === 0 : m.native_stages.length >= 2);
    const service = manifest.services[0];
    service.verification_predicate.required_stage_ids = change(manifest.native_stages.map((s) => s.id));
    // Keep all digest bindings valid so the stage list alone decides the result.
    for (const skill of manifest.skills) {
      if (skill.service_id === service.service_id) skill.dependency_digests[0] = catalogueDigest(service);
    }
    const { manifest_sha256, ...payload } = manifest;
    manifest.manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(source), /required_stage_ids/, label);
  }
});

test("rejects a manifest listing one service, skill, stage or capability twice", () => {
  // Each duplicate is repinned with a recomputed manifest digest, so only
  // the repeated identity can refuse it: services, skills and stages are
  // keyed by id inside a manifest, and declared_capabilities is a set.
  for (const mutate of [
    (m) => m.services.push(structuredClone(m.services[0])),
    (m) => m.skills.push(structuredClone(m.skills[0])),
    (m) => m.native_stages.push(structuredClone(m.native_stages[0])),
    (m) => m.declared_capabilities.push(m.declared_capabilities[0]),
  ]) {
    const source = nativeFixture();
    const manifest = source.manifests.find((m) => m.native_stages.length > 0);
    mutate(manifest);
    const { manifest_sha256, ...payload } = manifest;
    manifest.manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(source), /Duplicate identity/);
  }
});

test("rejects skill dependency digests that bind no exact dependency bytes", () => {
  // Each case is repinned with a recomputed manifest digest, so only the
  // dependency list can refuse it.
  for (const mutate of [
    (skill) => { skill.dependency_digests = ["not-a-digest"]; },
    (skill) => { skill.dependency_digests = [skill.dependency_digests[0], skill.dependency_digests[0]]; },
    (skill) => { skill.dependency_digests = skill.dependency_digests[0]; },
  ]) {
    const source = nativeFixture();
    const manifest = source.manifests[0];
    mutate(manifest.skills[0]);
    const { manifest_sha256, ...payload } = manifest;
    manifest.manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(source), /dependency digests must be distinct/);
  }
  const automatic = nativeFixture(); automatic.manifests[0].automatic_runs = true;
  const { manifest_sha256: stale, ...automaticBody } = automatic.manifests[0];
  automatic.manifests[0].manifest_sha256 = catalogueDigest(automaticBody);
  assert.throws(() => projectBackroomCatalogue(automatic), /Invalid source manifest profile/);
  // A recomputed manifest digest does not make an off-profile manifest
  // publishable: visibility and the definition/registry bindings are
  // checked against the published profile, not just carried through.
  for (const mutate of [
    (m) => { m.visibility_default = "public"; },
    (m) => { m.definition_sha256 = "not-a-digest"; },
    (m) => { m.registry_room_sha256 = 123; },
  ]) {
    const offProfile = nativeFixture();
    mutate(offProfile.manifests[0]);
    const { manifest_sha256: _old, ...payload } = offProfile.manifests[0];
    offProfile.manifests[0].manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(offProfile), /Invalid source manifest profile/);
  }
});

test("rejects a skill that does not bind a service the manifest offers", () => {
  const mutations = [
    (manifest) => { manifest.skills[0].service_id = "no-such-service"; },
    (manifest) => { manifest.skills[0].dependency_digests[0] = "0".repeat(64); },
    (manifest) => { manifest.skills[0].dependency_digests.pop(); },
    (manifest) => { manifest.skills[0].dependency_digests = null; },
  ];
  for (const mutate of mutations) {
    const source = nativeFixture();
    const manifest = source.manifests[0];
    mutate(manifest);
    const { manifest_sha256, ...payload } = manifest;
    manifest.manifest_sha256 = catalogueDigest(payload);
    assert.throws(() => projectBackroomCatalogue(source), /skill/i);
  }
});

test("CLI check fails when native source changed and never rewrites the retained public file", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json"), output = join(directory, "public.json");
    const encoded = encodePublicBackroomCatalogue(source);
    writeFileSync(input, JSON.stringify(source)); writeFileSync(output, encoded);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    const run = () => spawnSync(process.execPath, [command, input, output, "--check"], { encoding: "utf8" });
    assert.equal(run().status, 0);
    source.registry_sha256 = "b".repeat(64); writeFileSync(input, JSON.stringify(source));
    const stale = run(); assert.equal(stale.status, 1); assert.match(stale.stderr, /stale/);
    assert.equal(readFileSync(output, "utf8"), encoded);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("CLI refuses an output that is the source through a symlink or hard link", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json");
    const original = JSON.stringify(source);
    writeFileSync(input, original);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    for (const [name, link] of [["alias.json", symlinkSync], ["hardlink.json", linkSync]]) {
      const output = join(directory, name);
      link(input, output);
      const run = spawnSync(process.execPath, [command, input, output], { encoding: "utf8" });
      assert.equal(run.status, 1, name);
      assert.match(run.stderr, /different files/, name);
      assert.equal(readFileSync(input, "utf8"), original, name);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("CLI check still runs when invoked through a symlinked script path", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-link-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json"), output = join(directory, "public.json");
    const encoded = encodePublicBackroomCatalogue(source);
    writeFileSync(input, JSON.stringify(source)); writeFileSync(output, encoded);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    const link = join(directory, "project-backroom-catalogue-link.mjs");
    symlinkSync(command, link);
    const run = () => spawnSync(process.execPath, [link, input, output, "--check"], { encoding: "utf8" });
    const fresh = run();
    assert.equal(fresh.status, 0);
    assert.match(fresh.stdout, /Verified 111 public descriptors/);
    source.registry_sha256 = "b".repeat(64); writeFileSync(input, JSON.stringify(source));
    const stale = run(); assert.equal(stale.status, 1); assert.match(stale.stderr, /stale/);
    assert.equal(readFileSync(output, "utf8"), encoded);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("CLI still checks when it is reached through a symlink or hard link", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json"), output = join(directory, "public.json");
    const encoded = encodePublicBackroomCatalogue(source);
    writeFileSync(input, JSON.stringify(source)); writeFileSync(output, encoded);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    // Node resolves symlinks for import.meta.url but keeps argv[1] as typed,
    // and a hard link names the same file by a second path: a lexical entry
    // comparison ran neither alias and exited 0, reading as a passing check.
    // Linked beside the real layout, so its relative import still resolves.
    symlinkSync(fileURLToPath(new URL("../../examples", import.meta.url)), join(directory, "examples"), "dir");
    mkdirSync(join(directory, "protocol/scripts"), { recursive: true });
    for (const [name, link] of [["alias.mjs", symlinkSync], ["hardlink.mjs", linkSync]]) {
      const alias = join(directory, "protocol/scripts", name);
      link(command, alias);
      const fresh = spawnSync(process.execPath, [alias, input, output, "--check"], { encoding: "utf8" });
      assert.equal(fresh.status, 0, name);
      assert.match(fresh.stdout, /Verified 111 public descriptors/, name);
      source.registry_sha256 = "b".repeat(64); writeFileSync(input, JSON.stringify(source));
      const stale = spawnSync(process.execPath, [alias, input, output, "--check"], { encoding: "utf8" });
      assert.equal(stale.status, 1, name);
      assert.match(stale.stderr, /stale/, name);
      assert.equal(readFileSync(output, "utf8"), encoded, name);
      source.registry_sha256 = nativeFixture().registry_sha256;
      writeFileSync(input, JSON.stringify(source));
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
