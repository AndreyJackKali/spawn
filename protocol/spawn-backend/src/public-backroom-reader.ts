import { z } from "zod";
import {
  publicBackroomId,
  publicBackroomView,
  type PublicBackroomView,
} from "../../src/api/publicBackroomContract";
import {
  ECHO_PLATFORM_SEED_ID,
  ECHO_PUBLIC_DESCRIPTION,
} from "../../src/features/platformRooms/platformRoomPublicCopy";
import {
  assert,
  DomainError,
  hash,
  hasVisibleLabel,
  parseCommissioningJson,
  rows,
  type SqlLike,
} from "./common";
import type { Principal } from "./contracts";
import type { PlatformRoomRegistrationProof } from "./core/platform-room-public-service";
import { success } from "./http";
import type { McpNamespacePort } from "./external-work/mcp-ports";
import { PlatformRoomDirectoryStore } from "./core/platform-room-directory";
import type {
  PlatformRoomSeedConfiguration,
  PlatformRoomSeedProjection,
} from "./core/platform-room-seed-contracts";

const unavailable = () =>
  new DomainError("PUBLIC_BACKROOM_UNAVAILABLE", 503, true);
// The directory envelope is a small JSON object. Read it under the same
// 2 MiB bound the publisher client uses instead of response.json(), which
// buffers the whole body before the envelope schema ever runs, so a broken
// or hostile directory object cannot make this reader hold an unbounded
// body in memory inside the timeout window.
const MAX_RPC_RESPONSE_BYTES = 2 * 1024 * 1024;
async function boundedRpcJson(response: Response): Promise<unknown> {
  if (!response.body) throw unavailable();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      // The byte cap alone never trips on empty chunks; bound those too.
      if (size > MAX_RPC_RESPONSE_BYTES || parts.length >= 65_536) {
        await reader.cancel().catch(() => {});
        throw unavailable();
      }
      parts.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  try {
    // JSON.parse alone discards duplicate members (last value wins) and
    // turns 1e999 into Infinity; parse with the strict raw-JSON reader the
    // other external boundaries use, at this reader's own cap, so a
    // directory reply cannot carry two values for one field.
    return parseCommissioningJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      MAX_RPC_RESPONSE_BYTES,
    );
  } catch {
    throw unavailable();
  }
}
const envelope = z
  .object({ data: z.unknown(), request_id: publicBackroomId })
  .strict();
const principalSchema = z
  .object({
    owner_id: publicBackroomId,
    project_id: publicBackroomId,
    wallet_public_key: z
      .string()
      .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$(?![\s\S])/),
  })
  .strict();
const revision = z.number().int().positive().refine(Number.isSafeInteger);
const publishedRoom = publicBackroomView.shape.room
  .extend({
    room_id: publicBackroomId.refine((id) =>
      /^room_[A-Za-z0-9_-]{1,155}$(?![\s\S])/.test(id),
    ),
    agents: z.array(z.never()).length(0),
    tasks: z.array(z.never()).length(0),
  })
  .strict();
const ownedProof = z
  .object({ revision, projection: publishedRoom.nullable() })
  .strict()
  .nullable();
const publicationAgent = publicBackroomView.shape.room.shape.agents.element
  .extend({
    version: z.number().int().positive(),
    // The public agent schema refuses a blank-rendering mint or
    // publication time when present; the stored lobby projection must
    // not read one back as a verified mint or a publication time.
    verified_mint_address: z
      .string()
      .refine(hasVisibleLabel, "Must contain visible text")
      .nullable(),
    published_at: z
      .string()
      .min(1)
      .refine(hasVisibleLabel, "Must contain visible text"),
  })
  .strict();
const publicationTask = publicBackroomView.shape.room.shape.tasks.element
  .extend({
    published_at: z
      .string()
      .min(1)
      .refine(hasVisibleLabel, "Must contain visible text"),
  })
  .strict();

export async function publicBackroomRpc(
  namespace: McpNamespacePort,
  name: string,
  action: string,
  input: unknown,
  timeoutMs = 5000,
): Promise<unknown> {
  const controller = new AbortController();
  // A non-finite or non-positive timeout is not a deadline: setTimeout
  // collapses NaN, Infinity and values past the 32-bit timer range to about
  // 1ms, so a caller asking for "no timeout" (Infinity) instead lost every
  // RPC that took longer than a tick. Fall back to the default deadline and
  // clamp to the largest delay timers actually honour.
  const deadlineMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(timeoutMs, 2_147_483_647)
      : 5000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await namespace
          .get(namespace.idFromName(name))
          .fetch("https://internal.spawn/" + action, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(input),
            signal: controller.signal,
          });
        if (!response.ok) throw unavailable();
        const body = envelope.parse(await boundedRpcJson(response));
        return body.data;
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(unavailable()), deadlineMs);
      }),
    ]);
  } catch {
    throw unavailable();
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function handlePublicBackroom(
  request: Request,
  directory: McpNamespacePort,
  encodedRoomId: string | undefined,
): Promise<Response> {
  assert(request.method === "GET", "METHOD_NOT_ALLOWED", 405);
  assert(!request.headers.get("upgrade"), "WEBSOCKET_NOT_AVAILABLE", 403);
  assert(!new URL(request.url).search, "INVALID_PUBLIC_BACKROOM_REQUEST", 422);
  let decoded: string;
  try {
    decoded = decodeURIComponent(encodedRoomId ?? "");
  } catch {
    throw new DomainError("INVALID_PUBLIC_BACKROOM_ID", 422);
  }
  const parsedId = publicBackroomId.safeParse(decoded);
  assert(parsedId.success, "INVALID_PUBLIC_BACKROOM_ID", 422);
  let view: PublicBackroomView | null;
  try {
    const result = await publicBackroomRpc(
      directory,
      "directory",
      "room_detail",
      { id: parsedId.data },
    );
    view = publicBackroomView.nullable().parse(result);
    if (view && view.room.room_id !== parsedId.data) throw unavailable();
  } catch {
    throw unavailable();
  }
  if (!view) throw new DomainError("PUBLIC_BACKROOM_NOT_FOUND", 404);
  return success(view);
}

export function platformBackroomMetadata(
  projection: Pick<
    PlatformRoomSeedProjection,
    "room_id" | "name" | "description"
  >,
): PublicBackroomView {
  return publicBackroomView.parse({
    source: "platform_catalogue",
    room: {
      room_id: projection.room_id,
      name: projection.name,
      description: projection.description,
      agents: [],
      tasks: [],
    },
    has_more_publications: false,
  });
}

/** Display copy only. Apply after verification of the original seed projection. */
export function platformBackroomDisplayDescription(
  projection: Pick<PlatformRoomSeedProjection, "description" | "provenance">,
): string {
  return projection.provenance.seed_id === ECHO_PLATFORM_SEED_ID
    ? ECHO_PUBLIC_DESCRIPTION
    : projection.description;
}

interface DirectoryRecord {
  principal: string;
  revision: number;
  projection: string | null;
}
interface PublicBackroomAuthority {
  sql: SqlLike;
  transaction: <T>(read: () => T) => T;
  configuration: PlatformRoomSeedConfiguration;
  readOwned: (principal: Principal, roomId: string) => Promise<unknown>;
  readPlatform: (
    approved: PlatformRoomSeedProjection[],
    tokenMarkerRevision?: number,
  ) => Promise<unknown>;
}

/**
 * Old token links queued a null owner projection even when the seeded room
 * had never been owner-published. Do not infer that history from its token
 * alone. Preserve an exact, proven marker after writes that certify they did
 * not request a visibility change. Unknown history retains the denial.
 */
export function isSeedTokenPublicationMarker(
  sql: SqlLike,
  principal: Principal,
  room: {
    room_id: string;
    revision: number;
    visibility: string;
    token_binding?: { intent_id: string; mint_address: string } | null;
  },
  markerRevision: number,
  registration: PlatformRoomRegistrationProof,
  reviewedLegacyTokenRevision?: number,
): boolean {
  const token = room.token_binding;
  if (
    !token ||
    registration.room_id !== room.room_id ||
    room.visibility !== "private" ||
    room.revision !== markerRevision ||
    markerRevision < 2
  )
    return false;

  const args = [room.room_id, principal.owner_id, principal.project_id];
  const localMarker = rows<{ revision: number; projection: string | null }>(
    sql,
    "SELECT revision,projection FROM room_publications WHERE room_id=? AND owner=? AND project=?",
    ...args,
  )[0];
  if (
    localMarker?.revision !== markerRevision ||
    localMarker.projection !== null
  )
    return false;

  const events = rows<{
    sequence: number;
    room_revision: number;
    type: string;
    intent_id: string | null;
    mint_address: string | null;
    role_id: string | null;
    agent_id: string | null;
    agent_version: number | null;
  }>(
    sql,
    `SELECT sequence, json_extract(body, '$.data.room_revision') AS room_revision,
            json_extract(body, '$.type') AS type,
            json_extract(body, '$.data.intent_id') AS intent_id,
            json_extract(body, '$.data.mint_address') AS mint_address,
            json_extract(body, '$.data.role_id') AS role_id,
            json_extract(body, '$.data.agent_id') AS agent_id,
            json_extract(body, '$.data.agent_version') AS agent_version
       FROM room_events WHERE room_id=? AND owner=? AND project=?
       ORDER BY sequence LIMIT 64`,
    ...args,
  );
  const tokenIndex = events.findIndex(({ type }) => type === "room.token_linked");
  if (tokenIndex < 1) return false;
  const tokenRevision = tokenIndex + 1;
  if (tokenRevision <= registration.room_revision ||
      tokenRevision !== (reviewedLegacyTokenRevision ?? registration.room_revision + 1)) return false;
  const roles = new Map(registration.roles.map((role) => [role.revision, role]));
  if (roles.size !== registration.roles.length) return false;
  let matchedRoles = 0;
  if (!events.slice(0, tokenRevision).every((event, index) => {
    const expected = index + 1;
    if (event.sequence !== expected || event.room_revision !== expected)
      return false;
    if (index === 0) return event.type === "room.created";
    if (index === tokenIndex)
      return event.type === "room.token_linked" &&
        event.intent_id === token.intent_id &&
        event.mint_address === token.mint_address;
    if (event.type === "room.role_assigned") {
      const role = roles.get(expected);
      if (!role || role.role_id !== event.role_id ||
          role.agent_id !== event.agent_id || role.agent_version !== event.agent_version)
        return false;
      matchedRoles++;
      return true;
    }
    return reviewedLegacyTokenRevision === tokenRevision &&
      expected > registration.room_revision &&
      event.type === "room.private_original_attached";
  }) || matchedRoles !== roles.size) return false;

  const suffix = rows<{ total: number; safe: number }>(
    sql,
    `SELECT COUNT(*) AS total,
            COUNT(CASE WHEN sequence<=?
              AND json_extract(body,'$.data.room_revision')=sequence
              AND json_extract(body,'$.type')='room.updated'
              AND json_type(body,'$.data.visibility_requested')='false'
              THEN 1 END) AS safe
       FROM room_events WHERE room_id=? AND owner=? AND project=? AND sequence>?`,
    markerRevision, ...args, tokenRevision,
  )[0];
  return suffix.total === markerRevision - tokenRevision &&
    suffix.safe === suffix.total;
}

export async function readPublicBackroomDirectory(
  input: unknown,
  authority: PublicBackroomAuthority,
): Promise<PublicBackroomView | null> {
  const { id } = z.object({ id: publicBackroomId }).strict().parse(input);
  const { sql } = authority;
  const recordFor = () =>
    rows<DirectoryRecord>(
      sql,
      "SELECT principal,revision,projection FROM owner_room_directory WHERE room_id=?",
      id,
    )[0];
  if (id === "backrooms_main") {
    const publications = rows<{ id: string; kind: string; body: string }>(
      sql,
      "SELECT id,kind,body FROM projections ORDER BY rowid LIMIT 201",
    );
    const agents: PublicBackroomView["room"]["agents"] = [];
    const tasks: PublicBackroomView["room"]["tasks"] = [];
    // A corrupt lobby projection row is a directory outage, not a caller
    // error: surface the same retryable unavailable error the published
    // branch below uses instead of a raw SyntaxError/ZodError (which the
    // HTTP layer reports as a non-retryable 500). That covers an
    // unparseable or schema-invalid body and a duplicate agent/task id
    // the assembled view refuses.
    try {
    for (const row of publications.slice(0, 200)) {
      if (row.kind === "agents") {
        const agent = publicationAgent.parse(JSON.parse(row.body));
        assert(agent.agent_id === row.id, "PUBLIC_BACKROOM_UNAVAILABLE", 503);
        agents.push({
          agent_id: agent.agent_id,
          name: agent.name,
          backstory: agent.backstory,
        });
      } else if (row.kind === "tasks") {
        const task = publicationTask.parse(JSON.parse(row.body));
        assert(task.task_id === row.id, "PUBLIC_BACKROOM_UNAVAILABLE", 503);
        tasks.push({
          task_id: task.task_id,
          agent_id: task.agent_id,
          title: task.title,
          output: task.output,
        });
      } else throw unavailable();
    }
    return publicBackroomView.parse({
      source: "community_lobby",
      room: {
        room_id: id,
        name: "The Backrooms",
        description:
          "Fictional lore and explicitly published owner-created work",
        agents,
        tasks,
      },
      has_more_publications: publications.length > 200,
    });
    } catch {
      throw unavailable();
    }
  }

  const record = recordFor();
  if (record?.projection != null) {
    // A corrupt directory row is a directory outage, not a caller error:
    // surface the retryable unavailable error instead of a raw
    // SyntaxError/ZodError, which callers report as a non-retryable 500.
    let principal: z.infer<typeof principalSchema>;
    let saved: z.infer<typeof publishedRoom>;
    try {
      principal = principalSchema.parse(JSON.parse(record.principal));
      revision.parse(record.revision);
      saved = publishedRoom.parse(JSON.parse(record.projection));
    } catch {
      throw unavailable();
    }
    assert(saved.room_id === id, "PUBLIC_BACKROOM_UNAVAILABLE", 503);
    const proof = ownedProof.parse(await authority.readOwned(principal, id));
    return authority.transaction(() => {
      const current = recordFor();
      if (!current || current.projection === null) return null;
      assert(
        current.revision === record.revision &&
          current.principal === record.principal &&
          current.projection === record.projection,
        "PUBLIC_BACKROOM_UNAVAILABLE",
        503,
      );
      if (!proof?.projection) return null;
      assert(
        proof.revision === record.revision &&
          proof.projection.room_id === id &&
          hash(proof.projection) === hash(saved),
        "PUBLIC_BACKROOM_UNAVAILABLE",
        503,
      );
      return publicBackroomView.parse({
        source: "published_room",
        room: {
          room_id: proof.projection.room_id,
          name: proof.projection.name,
          description: proof.projection.description,
          agents: [],
          tasks: [],
        },
        has_more_publications: false,
      });
    });
  }

  // An owner rejection stays authoritative unless Workspace can prove this
  // exact marker was generated by a token link on a never-published seed.
  let tokenMarkerRevision: number | undefined;
  if (record) {
    // The safeParse below already treats a malformed principal as an
    // authoritative rejection; an unparseable stored principal or
    // revision is the same rejection, not a raw SyntaxError/ZodError.
    let principalJson: unknown;
    try {
      principalJson = JSON.parse(record.principal);
    } catch {
      return null;
    }
    const principal = principalSchema.safeParse(principalJson);
    if (
      !principal.success ||
      hash(principal.data) !== hash(authority.configuration.operator)
    )
      return null;
    const markerRevision = revision.safeParse(record.revision);
    if (!markerRevision.success || markerRevision.data < 2) return null;
    tokenMarkerRevision = markerRevision.data;
  }

  const catalogue = () => {
    if (
      !rows(
        sql,
        "SELECT name FROM sqlite_master WHERE type='table' AND name='platform_room_directory'",
      ).length
    )
      return [];
    return new PlatformRoomDirectoryStore(sql, authority.configuration).list();
  };
  const approved = catalogue().find((room) => room.room_id === id);
  if (!approved) return null;
  const verified = z
    .array(publicBackroomView.nullable())
    .length(1)
    .parse(await authority.readPlatform([approved], tokenMarkerRevision));
  assert(
    verified[0] === null ||
      (verified[0].source === "platform_catalogue" &&
        verified[0].room.room_id === id &&
        hash(verified[0]) === hash(platformBackroomMetadata(approved))),
    "PUBLIC_BACKROOM_UNAVAILABLE",
    503,
  );
  return authority.transaction(() => {
    const currentOwner = recordFor();
    if (record) {
      if (
        !currentOwner ||
        currentOwner.projection !== null ||
        currentOwner.revision !== record.revision ||
        currentOwner.principal !== record.principal
      )
        return null;
    } else {
      if (currentOwner?.projection === null) return null;
      assert(!currentOwner, "PUBLIC_BACKROOM_UNAVAILABLE", 503);
    }
    const current = catalogue().find((room) => room.room_id === id);
    if (!current) return null;
    assert(
      hash(current) === hash(approved),
      "PUBLIC_BACKROOM_UNAVAILABLE",
      503,
    );
    const view = verified[0];
    if (!view) return null;
    return {
      ...view,
      room: {
        ...view.room,
        description: platformBackroomDisplayDescription(current),
      },
    };
  });
}
