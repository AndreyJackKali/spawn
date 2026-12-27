import { z } from "zod";
import {
  assert,
  bytes,
  DomainError,
  hash,
  hasVisibleText,
  id,
  noSecrets,
  parseStoredJson,
  rows,
  type SqlLike,
} from "../common";
import { evidenceHash, identifier } from "../compute-credit-contracts";
import type { BullOrder } from "./bull-funded-order";
import type { BullBuyer, BullServiceRegistry } from "./bull-services";
import { idSchema, moneySchema } from "./contracts";

/** SPAWN services as a Monid provider (Monid program M31, Spawn issue #1152).
 *
 * Monid's connector holds one credential for all of its callers, so a call
 * proves "this came through Monid" and never who the buyer is. A call may
 * therefore only ask. The buyer approves the exact request and price in SPAWN,
 * under their own sign-in, and pays there through the existing order. */
export const MONID_PROVIDER_CONTRACT = "spawn.monid-provider.v1";

const digest = evidenceHash;
/** The caller's own secret. It names the request and is the only way to read it. */
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/);
const webAddress = z.url({ protocol: /^https$/ }).max(2000).refine((value) => {
  // zod runs this even after the url check failed.
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.username === "" && url.password === "" && url.hash === "";
});
const input = z.strictObject({
  brief: z.string().min(1).max(16384).refine(hasVisibleText),
  references: z.array(webAddress).max(8).refine((v) => new Set(v).size === v.length).default([]),
});
const service = z.strictObject({ room_id: identifier, service_id: identifier, service_revision: digest });
export const monidSubmission = z.strictObject({
  ...service.shape,
  /** Must equal the published price. A caller never sets one. */
  price_micro_usdc: moneySchema,
  input,
  request_key: requestKey,
});
export type MonidSubmission = z.input<typeof monidSubmission>;
export const monidListingChange = z.discriminatedUnion("listed", [
  z.strictObject({ listed: z.literal(true), expected_generation: z.number().int().nonnegative(), service_revision: digest }),
  z.strictObject({ listed: z.literal(false), expected_generation: z.number().int().nonnegative() }),
]);
export const monidApproval = z.strictObject({
  quote_digest: digest,
  origin_room_id: identifier,
  /** Whether the agent that asked may collect the accepted result. */
  share_result: z.boolean(),
});

const quote = z.strictObject({
  price_micro_usdc: moneySchema, currency: z.literal("USDC"), chain: z.literal("base"),
  turnaround_ms: z.number().int().positive(), cancellation_terms_hash: digest,
});
const stored = z.strictObject({
  commission_id: idSchema, service, name: z.string(), quote, quote_digest: digest, input_digest: digest,
  /** The brief. Null once the request ended without an approval: only its digest is kept. */
  input: input.nullable(),
  state: z.enum(["asked", "expired", "declined", "cancelled", "approved"]),
  buyer: z.strictObject({ owner_id: idSchema, project_id: idSchema }).nullable(),
  origin_room_id: identifier.nullable(), hire_id: idSchema.nullable(), share_result: z.boolean(),
});
type Stored = z.infer<typeof stored>;
const row = z.strictObject({ expires_ms: z.number().int().positive(), body: z.string() });
const listingRow = z.strictObject({
  generation: z.number().int().positive().safe(), revision: digest.nullable(), owner: idSchema, project: idSchema,
});

const file = z.strictObject({
  name: z.string().min(1).max(200).refine(hasVisibleText), content_type: z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/).max(100),
  size_bytes: z.number().int().nonnegative(), content_hash: digest, url: webAddress, url_expires_at_ms: z.number().int().positive(),
});
const delivered = z.strictObject({
  artifact_hash: digest, files: z.array(file).min(1).max(20),
  /** Who made it, as the room publishes it. */
  attribution: z.array(z.string().min(1).max(200)).min(1).max(20),
});
export type MonidDelivered = z.infer<typeof delivered>;

export interface MonidProviderPorts {
  registry: Pick<BullServiceRegistry, "offer" | "ownerView" | "select" | "read">;
  order(orderId: string): BullOrder | null;
  /** Create the buyer's own work order for exactly this request, or find the one made for this commission before.
   * It runs in the caller's transaction and answers for `BullServiceRegistry`'s origin check afterwards. */
  workOrder(buyer: BullBuyer, request: {
    commission_id: string; origin_room_id: string; brief: string; references: readonly string[]; input_digest: string;
  }): { work_order_id: string; input_digest: string } | null;
  /** The files the buyer's accepted delivery selected, behind links that end. Never the room's other work. */
  delivered(order: BullOrder): MonidDelivered | null;
  /** Whether the seller is waiting for the buyer. The question itself stays in SPAWN. */
  needsAnswer(hireId: string): boolean;
  /** The page in SPAWN where a signed-in buyer decides. */
  approvalUrl(commissionId: string): string;
}
export interface MonidProviderLimits {
  /** Requests per service that were not approved and whose time has not run out. A cancelled or declined one counts
   * until then, so asking and cancelling in turn cannot bury an owner or fill storage. */
  waitingPerService: number;
  /** How long the buyer has to decide. */
  decisionMs: number;
}

export type MonidCommissionStatus =
  | "awaiting_approval" | "expired" | "declined" | "cancelled" | "quote_outdated" | "awaiting_payment" | "payment_pending"
  | "in_progress" | "delivered_unreviewed" | "accepted" | "rejected" | "refund_due" | "refunded" | "paid_unreviewed";
const FINAL = new Set<MonidCommissionStatus>(["expired", "declined", "cancelled", "refunded", "paid_unreviewed", "accepted"]);

function parse<T>(schema: z.ZodType<T>, value: unknown, code: string, status: number): T {
  const parsed = schema.safeParse(value);
  assert(parsed.success, code, status);
  return parsed.data;
}

export class MonidProviderService {
  constructor(
    private sql: SqlLike,
    private tx: <T>(fn: () => T) => T,
    private ports: MonidProviderPorts,
    private limits: MonidProviderLimits,
    private now: () => number = Date.now,
  ) {
    for (const value of [limits.waitingPerService, limits.decisionMs])
      assert(Number.isSafeInteger(value) && value > 0, "INVALID_MONID_PROVIDER_LIMITS", 500);
    sql.exec("CREATE TABLE IF NOT EXISTS monid_service_listings(room TEXT, service TEXT, generation INTEGER NOT NULL, revision TEXT, owner TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(room,service))");
    sql.exec("CREATE TABLE IF NOT EXISTS monid_commissions(id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE, room TEXT NOT NULL, service TEXT NOT NULL, state TEXT NOT NULL, expires_ms INTEGER NOT NULL, body TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS monid_commissions_waiting ON monid_commissions(room,service,state,expires_ms)");
    sql.exec("CREATE INDEX IF NOT EXISTS monid_commissions_ending ON monid_commissions(state,expires_ms)");
  }

  // --- The service owner -------------------------------------------------

  private listing(room: string, name: string) {
    const found = rows<unknown>(this.sql, "SELECT generation,revision,owner,project FROM monid_service_listings WHERE room=? AND service=?", room, name)[0];
    return found === undefined ? undefined : parse(listingRow, found, "MONID_LISTING_CORRUPT", 500);
  }
  /** The offer as Monid's callers may see it: the owner listed this exact revision here, and it is still the published one. */
  private listed(room: string, name: string) {
    const entry = this.listing(room, name);
    if (!entry?.revision) return null;
    const offer = this.ports.registry.offer(room, name);
    return offer?.service_revision === entry.revision ? offer : null;
  }
  ownerListing(owner: BullBuyer, room: string, name: string) {
    const entry = this.listing(room, name);
    // Refuses anyone but the present owner, or the last enrolled one after a withdrawal.
    const { enrolled } = this.ports.registry.ownerView(owner, room, name);
    return {
      generation: entry?.generation ?? 0, listed: this.listed(room, name) !== null,
      service_revision: enrolled ? this.ports.registry.offer(room, name)?.service_revision ?? null : null,
    };
  }
  /** Enrolling a service in SPAWN does not list it on Monid, and neither does using Monid inside the room. This does. */
  setListing(owner: BullBuyer, room: string, name: string, change: z.infer<typeof monidListingChange>) {
    return this.tx(() => {
      const view = this.ownerListing(owner, room, name), entry = this.listing(room, name);
      const wanted = change.listed ? change.service_revision : null;
      if (entry && entry.generation === change.expected_generation + 1 && entry.revision === wanted &&
        entry.owner === owner.owner_id && entry.project === owner.project_id) return view;
      assert(view.generation === change.expected_generation, "MONID_LISTING_CHANGED", 409);
      if (change.listed) assert(view.service_revision === wanted, "BULL_SERVICE_CHANGED", 409);
      this.sql.exec("INSERT INTO monid_service_listings VALUES(?,?,?,?,?,?) ON CONFLICT(room,service) DO UPDATE SET generation=excluded.generation,revision=excluded.revision,owner=excluded.owner,project=excluded.project",
        room, name, view.generation + 1, wanted, owner.owner_id, owner.project_id);
      return this.ownerListing(owner, room, name);
    });
  }

  // --- Monid's callers ---------------------------------------------------

  /** Only what the owner published. No room content, members, activity or payment address. */
  services(after = "") {
    const services = [];
    let cursor = after;
    for (;;) {
      const found = rows<{ place: string; room: string; service: string }>(this.sql,
        "SELECT room||'/'||service place,room,service FROM monid_service_listings WHERE revision IS NOT NULL AND room||'/'||service>? ORDER BY place LIMIT 11", cursor);
      for (const [index, next] of found.entries()) {
        if (index === 10) break;
        cursor = next.place;
        const offer = this.listed(next.room, next.service);
        if (offer === null || offer.available_slots === 0) continue;
        const { card } = offer;
        services.push({
          room_id: card.room_id, service_id: card.service_id, service_revision: offer.service_revision,
          name: card.name, description: card.description, capability: card.capability, delivers: card.output_schemas,
          max_request_bytes: card.max_request_bytes, turnaround_ms: offer.turnaround_ms,
          ...money(offer.price_micro_usdc), cancellation_terms_hash: card.cancellation_terms_hash,
        });
        if (services.length === 10) return { services, next_after: index + 1 < found.length ? cursor : null };
      }
      if (found.length < 11) return { services, next_after: null };
    }
  }

  /** Ask for one commission. Nothing is bought, reserved or sent to the seller. The same key and request find the same one. */
  submit(raw: unknown) {
    const asked = parse(monidSubmission, raw, "INVALID_EXTERNAL_REQUEST", 422);
    const input_digest = hash({ schema: "spawn.monid-request.v1", input: asked.input });
    return this.tx(() => {
      const key = hash(asked.request_key);
      const prior = this.find("key_hash", key);
      if (prior !== null) {
        // Before looking at the listing: a lost answer is found again after the service changed or left.
        const { service: named, quote: at, input_digest: digest } = prior.is;
        assert(named.room_id === asked.room_id && named.service_id === asked.service_id && named.service_revision === asked.service_revision &&
          at.price_micro_usdc === asked.price_micro_usdc && digest === input_digest, "REQUEST_KEY_REUSED", 409);
        return this.view(prior);
      }
      const offer = this.listed(asked.room_id, asked.service_id);
      assert(offer !== null, "SERVICE_NOT_LISTED", 404);
      assert(offer.service_revision === asked.service_revision, "BULL_SERVICE_CHANGED", 409);
      assert(offer.price_micro_usdc === asked.price_micro_usdc, "PRICE_CHANGED", 409);
      assert(offer.available_slots > 0, "BULL_PROVIDER_AT_CAPACITY", 409);
      assert(bytes(JSON.stringify(asked.input)) <= offer.card.max_request_bytes, "REQUEST_TOO_LARGE", 413);
      assert([asked.input.brief, ...asked.input.references].every(noSecrets), "SECRET_IN_REQUEST", 422);
      const now = this.clock();
      this.forgetExpired(now);
      const waiting = rows<{ n: number }>(this.sql, "SELECT COUNT(*) n FROM monid_commissions WHERE room=? AND service=? AND state<>'approved' AND expires_ms>?",
        asked.room_id, asked.service_id, now)[0]!.n;
      assert(waiting < this.limits.waitingPerService, "TOO_MANY_WAITING", 429);
      const at = {
        price_micro_usdc: offer.price_micro_usdc, currency: "USDC" as const, chain: "base" as const,
        turnaround_ms: offer.turnaround_ms, cancellation_terms_hash: offer.card.cancellation_terms_hash,
      };
      const named = { room_id: asked.room_id, service_id: asked.service_id, service_revision: asked.service_revision };
      const is: Stored = {
        commission_id: id("monid_ask"), service: named, name: offer.card.name, quote: at, input: asked.input, input_digest,
        quote_digest: hash({ schema: "spawn.monid-quote.v1", service: named, quote: at, input_digest }),
        state: "asked", buyer: null, origin_room_id: null, hire_id: null, share_result: false,
      };
      const expires_ms = now + this.limits.decisionMs;
      this.sql.exec("INSERT INTO monid_commissions(id,key_hash,room,service,state,expires_ms,body) VALUES(?,?,?,?,?,?,?)",
        is.commission_id, key, named.room_id, named.service_id, is.state, expires_ms, JSON.stringify(is));
      return this.view({ is, expires_ms });
    });
  }
  status(commissionId: string, key: string) {
    return this.view(this.mine(commissionId, key));
  }
  /** Before the buyer decides, whoever asked may take the request back. Afterwards only the buyer can, in SPAWN. */
  cancel(commissionId: string, key: string) {
    return this.tx(() => {
      const found = this.mine(commissionId, key);
      if (found.is.state === "cancelled") return this.view(found);
      if (!this.undecided(found)) {
        assert(found.is.state !== "approved", "CANCEL_IN_SPAWN", 409);
        return this.view(found);
      }
      return this.view(this.save(found, { state: "cancelled", input: null }));
    });
  }
  /** Files only from a delivery that SPAWN's own review accepted, and only if the buyer agreed to share them. */
  result(commissionId: string, key: string) {
    const found = this.mine(commissionId, key), { status, order } = this.progress(found);
    assert(status === "accepted" && order?.delivery && order.review, "RESULT_NOT_ACCEPTED", 409);
    assert(found.is.share_result, "RESULT_KEPT_IN_SPAWN", 403);
    const given = this.ports.delivered(order);
    const result = parse(delivered, given, "RESULT_UNAVAILABLE", 409);
    // The files must be the very delivery that was reviewed.
    assert(result.artifact_hash === order.delivery.artifact_hash, "RESULT_UNAVAILABLE", 409);
    assert(result.files.every((item) => item.url_expires_at_ms > this.clock()), "RESULT_UNAVAILABLE", 409);
    return {
      ...this.view(found), ...result,
      acceptance: { delivery_revision: order.delivery.revision, review_receipt_id: order.review.receipt_id },
    };
  }

  // --- The buyer, signed in to SPAWN -------------------------------------

  /** Exactly what is being asked, for the page where the buyer decides. The brief is null once the request ended without an approval. */
  forApproval(buyer: BullBuyer, commissionId: string) {
    this.forgetExpired(this.clock());
    const found = this.forBuyer(buyer, commissionId), { is } = found;
    return { ...this.view(found), quote_digest: is.quote_digest, input: is.input, turnaround_ms: is.quote.turnaround_ms,
      cancellation_terms_hash: is.quote.cancellation_terms_hash, share_result: is.share_result };
  }
  /** Turns the request into the buyer's own hire. Payment is still a separate approval in the existing order. */
  approve(buyer: BullBuyer, commissionId: string, decision: z.infer<typeof monidApproval>) {
    return this.tx(() => {
      const found = this.forBuyer(buyer, commissionId), { is } = found;
      assert(decision.quote_digest === is.quote_digest, "QUOTE_CHANGED", 409);
      if (is.state === "approved") {
        assert(is.origin_room_id === decision.origin_room_id, "ALREADY_APPROVED", 409);
        return this.view(is.share_result === decision.share_result ? found : this.save(found, { share_result: decision.share_result }));
      }
      assert(this.undecided(found), "REQUEST_NOT_WAITING", 409);
      assert(this.current(is), "BULL_SERVICE_CHANGED", 409);
      assert(is.input !== null, "MONID_COMMISSION_CORRUPT", 500);
      const work = this.ports.workOrder(buyer, {
        commission_id: is.commission_id, origin_room_id: decision.origin_room_id,
        brief: is.input.brief, references: is.input.references, input_digest: is.input_digest,
      });
      assert(work !== null, "BULL_HIRE_ORIGIN_DENIED", 403);
      assert(work.input_digest === is.input_digest, "REQUEST_CHANGED", 409);
      const hire = this.ports.registry.select(buyer, {
        origin_room_id: decision.origin_room_id, work_order_id: work.work_order_id, ...is.service,
      });
      return this.view(this.save(found, {
        state: "approved", buyer: { owner_id: buyer.owner_id, project_id: buyer.project_id },
        origin_room_id: decision.origin_room_id, hire_id: hire.hire_id, share_result: decision.share_result,
      }));
    });
  }
  decline(buyer: BullBuyer, commissionId: string) {
    return this.tx(() => {
      const found = this.forBuyer(buyer, commissionId);
      if (found.is.state === "declined") return this.view(found);
      assert(this.undecided(found), "REQUEST_NOT_WAITING", 409);
      return this.view(this.save(found, { state: "declined", input: null }));
    });
  }

  // --- The host's alarm --------------------------------------------------

  /** Delete the briefs of requests that ran out unanswered. New requests do this too, but may never come. */
  tick() {
    this.forgetExpired(this.clock());
  }
  /** When `tick` next has something to do. Null when nothing waits. */
  nextWakeMs(): number | null {
    return rows<{ at: number | null }>(this.sql, "SELECT MIN(expires_ms) at FROM monid_commissions WHERE state='asked' AND json_valid(body)")[0]!.at;
  }

  // --- Shared ------------------------------------------------------------

  /** Nobody has decided and there is still time. It can be cancelled or declined, even when its offer has changed. */
  private undecided({ is, expires_ms }: { is: Stored; expires_ms: number }) {
    return is.state === "asked" && expires_ms > this.clock();
  }
  private current({ service: named }: Stored) {
    return this.listed(named.room_id, named.service_id)?.service_revision === named.service_revision;
  }
  private forgetExpired(now: number) {
    this.sql.exec("UPDATE monid_commissions SET state='expired',body=json_set(body,'$.state','expired','$.input',NULL) WHERE state='asked' AND expires_ms<=? AND json_valid(body)", now);
  }

  private clock() {
    const now = this.now();
    assert(Number.isSafeInteger(now) && now > 0, "CLOCK_UNAVAILABLE", 503);
    return now;
  }
  private find(column: "id" | "key_hash", value: string) {
    const found = rows<unknown>(this.sql, `SELECT expires_ms,body FROM monid_commissions WHERE ${column}=?`, value)[0];
    if (found === undefined) return null;
    const { expires_ms, body } = parse(row, found, "MONID_COMMISSION_CORRUPT", 500);
    let is: unknown;
    try { is = parseStoredJson(body); } catch { throw new DomainError("MONID_COMMISSION_CORRUPT", 500); }
    return { expires_ms, is: parse(stored, is, "MONID_COMMISSION_CORRUPT", 500) };
  }
  /** A wrong key and an unknown commission look the same. */
  private mine(commissionId: string, key: string) {
    const found = requestKey.safeParse(key).success ? this.find("key_hash", hash(key)) : null;
    assert(found !== null && found.is.commission_id === commissionId, "COMMISSION_NOT_FOUND", 404);
    return found;
  }
  private forBuyer(buyer: BullBuyer, commissionId: string) {
    const found = this.find("id", commissionId), held = found?.is.buyer;
    assert(found && (!held || (held.owner_id === buyer.owner_id && held.project_id === buyer.project_id)), "COMMISSION_NOT_FOUND", 404);
    return found;
  }
  private save(found: { is: Stored; expires_ms: number }, change: Partial<Stored>) {
    const is = { ...found.is, ...change };
    this.sql.exec("UPDATE monid_commissions SET state=?,body=? WHERE id=?", is.state, JSON.stringify(is), is.commission_id);
    return { ...found, is };
  }
  /** Read from SPAWN's own hire, order and review every time. Nothing here keeps a second copy of them. */
  private progress({ is, expires_ms }: { is: Stored; expires_ms: number }): { status: MonidCommissionStatus; order: BullOrder | null } {
    const only = (status: MonidCommissionStatus) => ({ status, order: null });
    if (is.state === "declined" || is.state === "cancelled" || is.state === "expired") return only(is.state);
    // An approval would be refused once the owner changed or unlisted the offer, so do not ask for one.
    if (is.state === "asked") return only(!this.undecided({ is, expires_ms }) ? "expired" : this.current(is) ? "awaiting_approval" : "quote_outdated");
    assert(is.buyer && is.hire_id, "MONID_COMMISSION_CORRUPT", 500);
    // This also refuses once the buyer lost the room or project the work belongs to.
    const hire = this.ports.registry.read(is.buyer, is.hire_id);
    if (hire.status === "cancelled") return only("cancelled");
    if (hire.status === "service_changed" || hire.status === "work_order_changed") return only("quote_outdated");
    if (!hire.funded_order_id) return only("awaiting_payment");
    const order = this.ports.order(hire.funded_order_id);
    assert(order && order.terms.order_id === hire.funded_order_id && order.terms.service_revision === is.service.service_revision &&
      order.terms.amount_micro === is.quote.price_micro_usdc, "ORDER_UNAVAILABLE", 409);
    const accepted = order.review?.decision === "accept" && order.delivery !== null &&
      hash(order.review.delivery) === hash(order.delivery) && order.review.order_digest === order.order_digest;
    const reviewed = accepted ? "accepted" : order.review ? "rejected" : "delivered_unreviewed";
    // What the chain shows outranks what SPAWN planned: the money may have been moved from outside. A release that
    // cannot be shown to follow the review does not count as accepted, as in the order's own `released_unreviewed`.
    const seen = order.deferred_credit?.receipt.kind ?? order.observed_settlement?.receipt.kind;
    const settling = (seen ?? order.settlement_intent?.kind) === "refund" ? "refund_due"
      : seen === "release" && (!accepted || order.observed_settlement?.review_chronology === "unproven") ? "paid_unreviewed" : reviewed;
    const status: MonidCommissionStatus = {
      funding_intent: "payment_pending", funding_submitted: "payment_pending", funded: "in_progress", funded_expired: "refund_due",
      delivered: "delivered_unreviewed", reviewed, settlement_intent: settling,
      released: accepted ? "accepted" : "paid_unreviewed", released_unreviewed: "paid_unreviewed", refunded: "refunded",
    }[order.status] as MonidCommissionStatus;
    return { status, order };
  }
  private view(found: { is: Stored; expires_ms: number }) {
    const { is, expires_ms } = found, { status } = this.progress(found), final = FINAL.has(status);
    const waiting = status === "awaiting_approval";
    return {
      contract: MONID_PROVIDER_CONTRACT, commission_id: is.commission_id, status, final,
      /** True only after SPAWN's own review accepted this delivery. A Monid run that "completed" says nothing about it. */
      reviewed_and_accepted: status === "accepted",
      service: is.service, name: is.name, input_digest: is.input_digest, ...money(is.quote.price_micro_usdc),
      approval_url: waiting ? this.ports.approvalUrl(is.commission_id) : null, approval_expires_at_ms: waiting ? expires_ms : null,
      needs_answer_in_spawn: is.hire_id !== null && !final && this.ports.needsAnswer(is.hire_id),
      result_shared: is.share_result, check_again_after_ms: final ? null : waiting ? 60_000 : 300_000,
    };
  }
}

/** One agreed price, paid once, in SPAWN. The seller's own tool costs are the seller's. */
function money(price_micro_usdc: string) {
  return { price_micro_usdc, currency: "USDC", paid_in: "SPAWN", includes_tool_costs: true } as const;
}
