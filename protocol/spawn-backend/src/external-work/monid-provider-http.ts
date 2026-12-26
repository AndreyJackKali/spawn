import { z } from "zod";
import { assert, DomainError } from "../common";
import { parseCommissioningJson } from "../commissioning/raw-json";
import { identifier } from "../compute-credit-contracts";
import type { BullBuyer } from "./bull-services";
import { idSchema } from "./contracts";
import { monidApproval, monidListingChange, type MonidProviderService } from "./monid-provider";
import { boundedBytes, isJsonMediaType } from "./request-body";

export interface MonidProviderHttpPorts {
  service: MonidProviderService;
  /** Whether the request carries the one credential SPAWN gave Monid. Compare it in constant time, and limit the rate here. */
  monid(request: Request): Promise<boolean>;
  /** The signed-in owner of this room. An agent's grant is not enough to list a service. */
  owner(room: string): Promise<BullBuyer>;
  /** The signed-in person deciding. An agent's grant is not enough to approve. */
  person(): Promise<BullBuyer>;
}

const place = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const page = z.strictObject({ after: place.optional() });
const keyed = z.strictObject({ request_key: z.string().max(128) });
const empty = z.strictObject({});

function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, "INVALID_EXTERNAL_REQUEST", 422);
  return parsed.data;
}
async function body(request: Request): Promise<unknown> {
  assert(isJsonMediaType(request.headers.get("content-type")), "JSON_REQUIRED", 415);
  const data = await boundedBytes(request, 32768);
  try {
    return parseCommissioningJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data));
  } catch {
    throw new DomainError("INVALID_JSON", 422);
  }
}
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
/** Every refusal has a code. An unknown fault says nothing about itself. */
async function answer(run: () => Promise<unknown>) {
  try { return reply({ data: await run() }); } catch (error) {
    return error instanceof DomainError ? reply({ error: { code: error.code } }, error.status) : reply({ error: { code: "INTERNAL" } }, 500);
  }
}
const parts = (path: string) => path.split("/").slice(1);

/** What Monid's connector calls, below `/monid/v1`. The request key travels in a body, so it stays out of address logs. */
export function routeMonidProvider(request: Request, path: string, ports: MonidProviderHttpPorts) {
  return answer(async () => {
    assert(await ports.monid(request), "MONID_CREDENTIAL_REQUIRED", 401);
    assert(new URL(request.url).search === "", "INVALID_EXTERNAL_REQUEST", 422);
    assert(request.method === "POST", "NOT_FOUND", 404);
    const [resource, commission, action, ...rest] = parts(path);
    assert(rest.length === 0, "NOT_FOUND", 404);
    if (resource === "services" && commission === undefined) return ports.service.services(read(page, await body(request)).after);
    assert(resource === "commissions", "NOT_FOUND", 404);
    if (commission === undefined) return ports.service.submit(await body(request));
    const id = read(idSchema, commission);
    assert(action === "status" || action === "result" || action === "cancel", "NOT_FOUND", 404);
    return ports.service[action](id, read(keyed, await body(request)).request_key);
  });
}

/** What SPAWN's own signed-in pages call. The host applies its usual same-site rule to every POST. */
export function routeMonidDecisions(request: Request, path: string, ports: MonidProviderHttpPorts) {
  return answer(async () => {
    assert(new URL(request.url).search === "", "INVALID_EXTERNAL_REQUEST", 422);
    const segments = parts(path), [resource, first, second] = segments, post = request.method === "POST";
    assert(segments.length === 3 && (post || request.method === "GET"), "NOT_FOUND", 404);
    if (resource === "monid-listings") {
      const room = read(identifier, first), service = read(identifier, second);
      const change = post ? read(monidListingChange, await body(request)) : null, owner = await ports.owner(room);
      return change ? ports.service.setListing(owner, room, service, change) : ports.service.ownerListing(owner, room, service);
    }
    assert(resource === "monid-approvals", "NOT_FOUND", 404);
    const id = read(idSchema, first);
    if (!post && second === "request") return ports.service.forApproval(await ports.person(), id);
    if (post && second === "approve") {
      const decision = read(monidApproval, await body(request));
      return ports.service.approve(await ports.person(), id, decision);
    }
    if (post && second === "decline") {
      read(empty, await body(request));
      return ports.service.decline(await ports.person(), id);
    }
    throw new DomainError("NOT_FOUND", 404);
  });
}
