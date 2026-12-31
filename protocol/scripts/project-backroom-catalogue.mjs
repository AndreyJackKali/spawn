import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isCliEntry } from "../../examples/bull-commission/cli-entry.mjs";

const canonical = (value) => Array.isArray(value)
  ? "[" + value.map(canonical).join(",") + "]"
  : value !== null && typeof value === "object"
    ? "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
    : JSON.stringify(value);
export const catalogueDigest = (value) => createHash("sha256").update(canonical(value)).digest("hex");
const digest = /^[a-f0-9]{64}$/;
const requireValue = (value, message) => { if (!value) throw Error(message); };

function shape(value, required, optional = []) {
  requireValue(value && typeof value === "object" && !Array.isArray(value), "Invalid source catalogue object");
  requireValue(required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key)),
  "Source catalogue fields changed; review the public projection");
}

function knownManifest(m) {
  shape(m, ["schema_version", "room_id", "site", "campus_id", "source_kind", "native_target_room_id",
    "definition_sha256", "registry_room_sha256", "archetype", "visibility_default", "automatic_runs",
    "custodian", "services", "skills", "native_stages", "declared_capabilities", "manifest_sha256"], ["video_tool"]);
  requireValue(m.schema_version === "spawn.backroom-manifest.v1" && digest.test(m.manifest_sha256) &&
    m.automatic_runs === false, "Invalid source manifest profile");
  // The published profile is private-by-default with digest bindings (all
  // 111 manifests): a source manifest flipping visibility_default to
  // "public", or carrying a non-digest definition/registry hash, would
  // otherwise project verbatim under a top level that still claims the
  // safe profile. definition_sha256 is null on 5 of the 111 manifests.
  requireValue(m.visibility_default === "private" &&
    (m.definition_sha256 === null || digest.test(m.definition_sha256)) &&
    digest.test(m.registry_room_sha256), "Invalid source manifest profile");
  const { manifest_sha256, ...body } = m;
  requireValue(catalogueDigest(body) === manifest_sha256, "Source manifest digest mismatch");
  shape(m.custodian, ["name", "persona", "duties"]);
  requireValue(Array.isArray(m.services) && Array.isArray(m.skills) && Array.isArray(m.native_stages), "Invalid source manifest collections");
  for (const s of m.skills) {
    shape(s, ["skill_id", "version", "service_id", "dependency_digests"]);
    // Dependency digests bind the skill to exact dependency bytes, like
    // the manifest digest above: a non-digest, a repeated digest or a
    // bare string in place of the list binds nothing, so refuse it
    // instead of projecting it verbatim.
    requireValue(Array.isArray(s.dependency_digests) &&
      s.dependency_digests.every((d) => typeof d === "string" && digest.test(d)) &&
      new Set(s.dependency_digests).size === s.dependency_digests.length,
    "Skill dependency digests must be distinct SHA-256 digests");
  }
  for (const s of m.native_stages) shape(s, ["id", "contributor", "evidence", "roleId", "action", "roleName"], ["manualEvidence", "inputStepIds"]);
  // inputStepIds name the earlier stages a stage consumes, in workflow
  // order: an unknown, self, later or repeated input is a dependency no
  // run of the published workflow can satisfy, so refuse it here instead
  // of projecting it verbatim.
  const stageIds = m.native_stages.map((s) => s.id);
  for (let i = 0; i < m.native_stages.length; i++) {
    const inputs = m.native_stages[i].inputStepIds;
    if (inputs === undefined) continue;
    requireValue(Array.isArray(inputs) && new Set(inputs).size === inputs.length &&
      inputs.every((id) => stageIds.indexOf(id) >= 0 && stageIds.indexOf(id) < i),
    "Stage inputs must name earlier stages in the same manifest");
  }
  for (const s of m.services) {
    shape(s, ["service_id", "title", "required_inputs_schema", "permitted_outputs_and_rights",
      "expected_turnaround_sec", "base_price_micro_usd", "currency", "verification_predicate"]);
    shape(s.required_inputs_schema, ["type", "properties", "required", "additionalProperties"]);
    shape(s.required_inputs_schema.properties, ["brief", "materials_and_permissions"]);
    shape(s.required_inputs_schema.properties.brief, ["type", "minLength", "description"]);
    shape(s.required_inputs_schema.properties.materials_and_permissions, ["type", "minLength", "description"]);
    shape(s.permitted_outputs_and_rights, ["outputs", "rights_scope"]);
    shape(s.verification_predicate, ["type", "acceptance", "required_stage_ids"]);
  }
  // Services, skills and stages are keyed by id inside a manifest (a skill
  // binds a service_id, verification names required_stage_ids), and
  // declared_capabilities is a set: listing one identity twice publishes
  // two entries for one slot, so refuse duplicates within a manifest.
  const uniqueIds = (entries, key) => new Set(entries.map((entry) => entry[key])).size === entries.length;
  requireValue(uniqueIds(m.services, "service_id") && uniqueIds(m.skills, "skill_id") &&
    uniqueIds(m.native_stages, "id") && Array.isArray(m.declared_capabilities) &&
    new Set(m.declared_capabilities).size === m.declared_capabilities.length,
  "Duplicate identity in source manifest collections");
  // parseBackroomCatalogue refuses the whole public catalogue unless every
  // skill names a service its manifest offers and its dependency_digests
  // bind that service, the custodian/stages/capabilities payload and the
  // definition digest. A recomputed manifest checksum masks a broken
  // binding, so projection must refuse it before publishing.
  const services = new Map(m.services.map((s) => [s.service_id, s]));
  requireValue(services.size === m.services.length,
    "Source manifest services must not repeat a service_id");
  // parseBackroomCatalogue compares each service's verification steps with
  // the full workflow in order, including the empty list for rooms without stages.
  for (const service of m.services) {
    const required = service.verification_predicate.required_stage_ids;
    requireValue(Array.isArray(required) && required.length === stageIds.length &&
      stageIds.every((id, index) => required[index] === id),
    "Service required_stage_ids must match the native stages in order");
  }
  for (const skill of m.skills) {
    const offer = services.get(skill.service_id);
    requireValue(offer, "Source skill must name a service the manifest offers");
    const expected = [
      catalogueDigest(offer),
      catalogueDigest({
        custodian: m.custodian,
        native_stages: m.native_stages,
        declared_capabilities: m.declared_capabilities,
      }),
      ...(m.definition_sha256 ? [m.definition_sha256] : []),
    ];
    requireValue(Array.isArray(skill.dependency_digests) &&
      skill.dependency_digests.length === expected.length &&
      skill.dependency_digests.every((value, index) => value === expected[index]),
    "Source skill dependency_digests must bind its service and manifest payload");
  }
}

/** Deterministic publication transform. The source is checked-in native JSON,
 * never an HTTP request or a grant. New source fields fail for explicit review.
 * The ordinary export scanner still checks every generated byte. */
export function projectBackroomCatalogue(source) {
  shape(source, ["schema_version", "registry_sha256", "automatic_runs", "offers_enabled", "manifests"]);
  requireValue(source.schema_version === "spawn.backroom-manifests.v1" && digest.test(source.registry_sha256) &&
    source.automatic_runs === false && source.offers_enabled === false &&
    Array.isArray(source.manifests) && source.manifests.length === 111, "Invalid source catalogue profile");
  for (const m of source.manifests) knownManifest(m);
  // The 111 count alone does not prove 111 rooms: a copied manifest keeps a
  // valid digest and the count while silently dropping another room, and
  // parseBackroomCatalogue refuses duplicate room_ids and sites downstream.
  // Refuse here instead of publishing a catalogue that parser rejects.
  const roomIds = new Set(), sites = new Set();
  for (const m of source.manifests) {
    requireValue(!roomIds.has(m.room_id) && !sites.has(m.site),
      "Duplicate room or site in source catalogue");
    roomIds.add(m.room_id);
    sites.add(m.site);
  }
  const output = structuredClone(source);
  output.schema_version = "spawn.public-backroom-manifests.v1";
  output.source_catalogue_sha256 = catalogueDigest(source);
  for (const m of output.manifests) {
    const original = m.manifest_sha256;
    delete m.manifest_sha256;
    m.source_manifest_sha256 = original;
    m.schema_version = "spawn.public-backroom-manifest.v1";
    m.native_target_room_id = null;
    m.manifest_sha256 = catalogueDigest(m);
  }
  return output;
}

export const encodePublicBackroomCatalogue = (source) => JSON.stringify(projectBackroomCatalogue(source), null, 2) + "\n";

async function main() {
  const [sourcePath, outputPath, flag, ...extra] = process.argv.slice(2);
  requireValue(sourcePath && outputPath && extra.length === 0 && (flag === undefined || flag === "--check"),
    "Usage: node scripts/project-backroom-catalogue.mjs <native-catalogue.json> <public-catalogue.json> [--check]");
  // The write below replaces the output unconditionally, so naming the
  // source through a symlink alias or a hard link sharing its inode would
  // destroy the native catalogue it just projected, after a
  // successful-looking run. A hard link has a different real path, so
  // compare device+inode when both paths exist, as the atlas export does.
  const sameFile = (a, b) => {
    try {
      const left = statSync(a), right = statSync(b);
      if (left.dev === right.dev && left.ino === right.ino) return true;
    } catch { /* output may not exist yet; fall through to path checks */ }
    try { return realpathSync(a) === realpathSync(b); }
    catch { return resolve(a) === resolve(b); }
  };
  requireValue(!sameFile(sourcePath, outputPath), "Source and public catalogue must be different files");
  let source;
  try { source = JSON.parse(await readFile(sourcePath, "utf8")); }
  catch { throw Error("Cannot read native catalogue JSON"); }
  const encoded = encodePublicBackroomCatalogue(source);
  if (flag === "--check") {
    requireValue(await readFile(outputPath, "utf8") === encoded,
      "Public catalogue is stale; regenerate and review the changed public descriptors");
  } else await writeFile(outputPath, encoded);
  console.log("Verified 111 public descriptors against source " + catalogueDigest(source));
}

if (isCliEntry(import.meta)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
