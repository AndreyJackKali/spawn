import { afterEach, describe, expect, it } from "vitest";
import { hash } from "../../src/common";
import { PlatformRoomDirectoryStore } from "../../src/core/platform-room-directory";
import { CorePlatformRoomSeeder } from "../../src/core/platform-room-seed";
import { backroomsFixture } from "./backrooms-host.fixture";

const all: ReturnType<typeof backroomsFixture>[] = [];
const fixture = () => {
  const f = backroomsFixture("fixture_project");
  all.push(f);
  return f;
};
afterEach(() => {
  for (const f of all.splice(0)) f.close();
});

describe("platform room directory refusals", () => {
  it("refuses a retained row whose body is not JSON as directory corruption", () => {
    const f = fixture();
    const store = new PlatformRoomDirectoryStore(f.sql, f.configuration);
    f.sql.exec(
      "INSERT INTO platform_room_directory(namespace,identity_key,room_id,owner_hash,publication_id,projection_hash,body) VALUES(?,?,?,?,?,?,?)",
      f.configuration.packet.catalogue_id,
      "seed_corrupt",
      "room_corrupt",
      hash(f.configuration.operator),
      "sha256:" + "a".repeat(64),
      "sha256:" + "b".repeat(64),
      "{corrupt",
    );
    expect(() => store.list()).toThrow(
      expect.objectContaining({ code: "PLATFORM_DIRECTORY_CORRUPT", status: 500 }),
    );
  });

  it("refuses a second seed publishing a room id already in the directory", () => {
    const f = fixture();
    const seeder = new CorePlatformRoomSeeder(f.sql, f.workspace, f.rooms, f.configuration);
    seeder.seedWithSession(f.session, "seed", {
      catalogue_id: f.configuration.packet.catalogue_id,
      catalogue_version: f.configuration.packet.catalogue_version,
      manifest_digest: f.configuration.packet.manifest_digest,
      plan_digest: f.configuration.packet.plan.digest,
    });
    const publications = seeder.publicationsWithSession(f.session);
    const store = new PlatformRoomDirectoryStore(f.sql, f.configuration);
    const first = publications[0]!;
    store.publish({ principal: f.principal, ...first });
    const second = publications[1]!;
    const colliding = {
      ...second.projection,
      room_id: first.projection.room_id,
    };
    expect(() =>
      store.publish({
        principal: f.principal,
        publication_id: second.publication_id,
        projection: colliding,
        projection_hash: hash(colliding),
      }),
    ).toThrow(
      expect.objectContaining({
        code: "PLATFORM_DIRECTORY_IDENTITY_CONFLICT",
        status: 409,
      }),
    );
    expect(store.list()).toHaveLength(1);
  });
});
