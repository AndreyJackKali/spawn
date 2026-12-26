import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import {
  parsePlatformSeedConfiguration,
  type PlatformRoomSeedConfiguration,
  type PlatformRoomSeedProjection,
} from "./platform-room-seed-contracts";
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const bareDigest = z.string().regex(/^[a-f0-9]{64}$/);
const projectionSchema = z
  .object({
    room_id: key,
    name: z.string(),
    description: z.string(),
    kind: z.enum(["coding", "art", "video", "research", "live_avatar"]),
    owned_by: z.literal("platform"),
    seed_state: z.literal("idle"),
    state_observed_at: z.iso.datetime(),
    agents: z.array(z.never()).length(0),
    tasks: z.array(z.never()).length(0),
    public_contact: z.null(),
    service: z
      .object({
        availability: z.literal("unconfigured"),
        customer_price: z.null(),
      })
      .strict(),
    provenance: z
      .object({
        catalogue_id: z.literal("spawn-demo-platform-rooms"),
        catalogue_version: z.literal(1),
        seed_id: key,
        template_version: z.number().int().positive(),
        manifest_digest: bareDigest,
        plan_digest: bareDigest,
        source_artifact_sha256: bareDigest,
      })
      .strict(),
  })
  .strict();
const publicationSchema = z
  .object({
    principal: z
      .object({ owner_id: key, project_id: key, wallet_public_key: z.string() })
      .strict(),
    publication_id: digest,
    projection_hash: digest,
    projection: projectionSchema,
  })
  .strict();
/** Additive table in the existing directory DO. A binding-only Core publisher
 * may publish approved catalogue metadata, never private contacts or prices. */
export class PlatformRoomDirectoryStore {
  private readonly configured: PlatformRoomSeedConfiguration | null;
  constructor(
    private readonly sql: SqlLike,
    configuration: unknown = null,
  ) {
    this.configured =
      configuration === null
        ? null
        : parsePlatformSeedConfiguration(configuration);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS platform_room_directory(namespace TEXT NOT NULL,identity_key TEXT NOT NULL,room_id TEXT UNIQUE NOT NULL,owner_hash TEXT NOT NULL,publication_id TEXT UNIQUE NOT NULL,projection_hash TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(namespace,identity_key))",
    );
  }
  publish(input: unknown): { publication_id: string; projection_hash: string } {
    const c = this.configured;
    assert(c, "PLATFORM_SEED_NOT_CONFIGURED", 503);
    assert(c.publish_catalogue, "PLATFORM_CATALOGUE_NOT_APPROVED", 403);
    const parsed = publicationSchema.safeParse(input);
    assert(parsed.success, "INVALID_PLATFORM_ROOM_PUBLICATION", 422);
    const p = parsed.data;
    assert(
      hash(p.principal) === hash(c.operator),
      "PLATFORM_SEED_OPERATOR_REQUIRED",
      403,
    );
    assert(
      hash(p.projection) === p.projection_hash,
      "PLATFORM_SEED_PUBLICATION_MISMATCH",
      409,
    );
    const provenance = p.projection.provenance,
      packet = c.packet;
    const entry = packet.templates.find(
      (entry) => entry.seed_id === provenance.seed_id,
    );
    assert(
      entry &&
        provenance.catalogue_id === packet.catalogue_id &&
        provenance.catalogue_version === packet.catalogue_version &&
        provenance.template_version === entry.template_version &&
        provenance.manifest_digest === packet.manifest_digest &&
        provenance.plan_digest === packet.plan.digest &&
        provenance.source_artifact_sha256 === c.source_artifact_sha256,
      "PLATFORM_SEED_MANIFEST_CHANGED",
      409,
    );
    assert(
      p.projection.name === entry.name &&
        p.projection.description === entry.description &&
        p.projection.kind === entry.kind,
      "PLATFORM_SEED_PROJECTION_CHANGED",
      409,
    );
    assert(
      p.publication_id ===
        hash({
          domain: "spawn.platform-room-seed-publication.v1",
          owner: c.operator.owner_id,
          project: c.operator.project_id,
          plan_digest: packet.plan.digest,
          seed_id: entry.seed_id,
        }),
      "PLATFORM_SEED_PUBLICATION_MISMATCH",
      409,
    );
    const previous = rows<{
      owner_hash: string;
      publication_id: string;
      projection_hash: string;
    }>(
      this.sql,
      "SELECT owner_hash,publication_id,projection_hash FROM platform_room_directory WHERE namespace=? AND identity_key=?",
      packet.catalogue_id,
      entry.seed_id,
    );
    if (previous.length) {
      assert(
        previous[0].owner_hash === hash(c.operator),
        "PLATFORM_DIRECTORY_OWNER_CONFLICT",
        409,
      );
      assert(
        previous[0].publication_id === p.publication_id &&
          previous[0].projection_hash === p.projection_hash,
        "PLATFORM_DIRECTORY_IDENTITY_CONFLICT",
        409,
      );
    } else {
      // room_id and publication_id are unique across the whole table, not
      // just within this catalogue namespace: a second seed naming a room
      // another seed already published (or a retained row from another
      // namespace) is the same identity conflict the replay check above
      // reports, not a raw UNIQUE constraint failure from the insert.
      assert(
        !rows(
          this.sql,
          "SELECT 1 FROM platform_room_directory WHERE room_id=? OR publication_id=?",
          p.projection.room_id,
          p.publication_id,
        ).length,
        "PLATFORM_DIRECTORY_IDENTITY_CONFLICT",
        409,
      );
      this.sql.exec(
        "INSERT INTO platform_room_directory(namespace,identity_key,room_id,owner_hash,publication_id,projection_hash,body) VALUES(?,?,?,?,?,?,?)",
        packet.catalogue_id,
        entry.seed_id,
        p.projection.room_id,
        hash(c.operator),
        p.publication_id,
        p.projection_hash,
        JSON.stringify(p.projection),
      );
    }
    return {
      publication_id: p.publication_id,
      projection_hash: p.projection_hash,
    };
  }
  list(): PlatformRoomSeedProjection[] {
    const configured = this.configured;
    if (!configured?.publish_catalogue) return [];
    const packet = configured.packet;
    const seenSeeds = new Set<string>();
    const seenRooms = new Set<string>();
    return rows<{
      identity_key: string;
      room_id: string;
      publication_id: string;
      body: string;
      projection_hash: string;
    }>(
      this.sql,
      "SELECT identity_key,room_id,publication_id,body,projection_hash FROM platform_room_directory WHERE namespace=? AND owner_hash=? ORDER BY rowid LIMIT 6",
      packet.catalogue_id,
      hash(configured.operator),
    ).map((row) => {
      let body: unknown;
      try {
        body = JSON.parse(row.body);
      } catch {
        throw new DomainError("PLATFORM_DIRECTORY_CORRUPT", 500);
      }
      const parsed = projectionSchema.safeParse(body);
      assert(
        parsed.success && hash(parsed.data) === row.projection_hash,
        "PLATFORM_DIRECTORY_CORRUPT",
        500,
      );
      const projection = parsed.data;
      const provenance = projection.provenance;
      const entry = packet.templates.find(
        (candidate) => candidate.seed_id === provenance.seed_id,
      );
      assert(
        entry &&
          row.identity_key === provenance.seed_id &&
          row.room_id === projection.room_id &&
          !seenSeeds.has(provenance.seed_id) &&
          !seenRooms.has(projection.room_id) &&
          provenance.catalogue_id === packet.catalogue_id &&
          provenance.catalogue_version === packet.catalogue_version &&
          provenance.template_version === entry.template_version &&
          provenance.manifest_digest === packet.manifest_digest &&
          provenance.plan_digest === packet.plan.digest &&
          provenance.source_artifact_sha256 ===
            configured.source_artifact_sha256 &&
          projection.name === entry.name &&
          projection.description === entry.description &&
          projection.kind === entry.kind &&
          row.publication_id ===
            hash({
              domain: "spawn.platform-room-seed-publication.v1",
              owner: configured.operator.owner_id,
              project: configured.operator.project_id,
              plan_digest: packet.plan.digest,
              seed_id: entry.seed_id,
            }),
        "PLATFORM_DIRECTORY_CORRUPT",
        500,
      );
      seenSeeds.add(provenance.seed_id);
      seenRooms.add(projection.room_id);
      return projection as PlatformRoomSeedProjection;
    });
  }
}
