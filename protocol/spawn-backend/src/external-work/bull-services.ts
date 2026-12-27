import { z } from "zod";
import {
  assert,
  DomainError,
  hash,
  id,
  parseCommissioningJson,
  rows,
  type SqlLike,
} from "../common";
import { retainedServiceCardSchema } from "../commissioning/contracts";
import { evidenceHash, identifier } from "../compute-credit-contracts";
import { idSchema, moneySchema, type ExternalPrincipal } from "./contracts";
import type {
  AgentConversationStore,
  ConversationParticipant,
} from "./agent-conversations";
import type { BullFundedTerms, BullOrder } from "./bull-funded-order";

const wallet = z
  .string()
  .regex(/^0x[0-9a-f]{40}$/)
  .refine((v) => !/^0x0{40}$/.test(v));
const provider = z
  .object({
    // Retained re-read, not a new write: the host resolves the currently
    // published card, which may predate the #1153 visible-text guard and
    // carry a blank-only name/description the prior writer accepted.
    // Parsing it with the strict schema strands the service (409) on
    // every hire/list/ownerView re-read; see commissioning/protocol.ts
    // validateRetainedCommissionTerms for the same rule on terms/cards.
    card: retainedServiceCardSchema,
    publication_hash: evidenceHash,
    owner_id: idSchema,
    project_id: idSchema,
    installation_id: idSchema,
    grant_id: idSchema,
    grant_epoch: z.number().int().positive(),
    payee: wallet,
    arbiter: wallet,
    chain: z.literal("base"),
    currency: z.literal("USDC"),
    // Zod runs this refine even after the money regex failed; never hand
    // BigInt non-digits, or safeParse leaks a raw SyntaxError instead of
    // the typed BULL_SERVICE_SOURCE_MISMATCH the caller asserts.
    price_micro_usdc: moneySchema.refine((v) => /^[1-9][0-9]{0,18}$/.test(v)),
    turnaround_ms: z.number().int().positive(),
    reviewer_id: idSchema,
    qualification_evidence_hash: evidenceHash,
  })
  .strict();
export type BullProvider = z.infer<typeof provider>;

/** Canonical host returns null for a withdrawn/private publication or an installation
 * that no longer has its accepting operator and room grants. Current capacity is
 * read separately so a temporarily busy provider does not acquire a new identity. */
export type BullProviderSource = {
  provider: BullProvider;
  participant: ConversationParticipant;
  available_slots: number;
  grant_expires_at_ms: number;
};
export interface BullBuyer {
  owner_id: string;
  project_id: string;
  installation_id?: string;
}
export const serviceSelection = z
  .object({
    origin_room_id: identifier,
    work_order_id: idSchema,
    room_id: identifier,
    service_id: identifier,
    service_revision: evidenceHash,
  })
  .strict();
type Selection = z.infer<typeof serviceSelection>;
const requirements = z
  .object({ deliverable_digest: evidenceHash, criteria_digest: evidenceHash })
  .strict();
export type BullHireRequirements = z.infer<typeof requirements>;
export const enrollmentChange = z.discriminatedUnion("enabled", [
  z
    .object({
      enabled: z.literal(true),
      expected_generation: z.number().int().nonnegative(),
      provider_digest: evidenceHash,
    })
    .strict(),
  z
    .object({
      enabled: z.literal(false),
      expected_generation: z.number().int().nonnegative(),
    })
    .strict(),
]);
const enrollmentRow = z
  .object({
    generation: z.number().int().positive().safe(),
    digest: evidenceHash.nullable(),
    owner: idSchema,
    project: idSchema,
  })
  .strict();
type Enrollment = z.infer<typeof enrollmentRow>;
// The stored hire body is re-read from shared storage, so decode()
// validates it against the exact shape save() writes, like the
// enrollment row above; a wrong-schema object must surface as
// BULL_HIRE_CORRUPT, not be cast and read as not-found/conflict.
const hireRow = serviceSelection
  .extend({
    requirements,
    hire_id: idSchema,
    buyer_owner: idSchema,
    buyer_project: idSchema,
    buyer_installation: idSchema.nullable(),
    seller_project: idSchema,
    conversation_id: idSchema.nullable(),
    funded_order_id: idSchema.nullable(),
    funded_terms_digest: evidenceHash.nullable(),
    cancelled: z.boolean(),
  })
  .strict();
type Hire = z.infer<typeof hireRow>;

export class BullServiceRegistry {
  constructor(
    private sql: SqlLike,
    private tx: <T>(fn: () => T) => T,
    private source: (
      room: string,
      service: string,
    ) => BullProviderSource | null,
    private origin: (
      buyer: BullBuyer,
      room: string,
      workOrder: string,
    ) => BullHireRequirements | null,
    private now: () => number = Date.now,
  ) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS bull_service_enrollments(room TEXT, service TEXT, generation INTEGER NOT NULL, digest TEXT, owner TEXT NOT NULL, project TEXT NOT NULL, PRIMARY KEY(room,service))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS bull_service_hires(id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, work_order TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(owner,project,work_order))",
    );
  }

  private nowMs(code: string, status: number): number {
    let now: unknown;
    try {
      assert(typeof this.now === "function", code, status);
      now = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(code, status);
    }
    assert(
      typeof now === "number" && Number.isSafeInteger(now) && now > 0,
      code,
      status,
    );
    return now;
  }

  private enrollment(room: string, service: string) {
    const row = rows<unknown>(
      this.sql,
      "SELECT generation,digest,owner,project FROM bull_service_enrollments WHERE room=? AND service=?",
      room,
      service,
    )[0];
    if (!row) return undefined;
    const parsed = enrollmentRow.safeParse(row);
    assert(parsed.success, "BULL_ENROLLMENT_CORRUPT", 500);
    return parsed.data;
  }
  private current(room: string, service: string) {
    const source = this.source(room, service);
    if (!source) return null;
    const parsedProvider = provider.safeParse(source.provider);
    assert(parsedProvider.success, "BULL_SERVICE_SOURCE_MISMATCH", 409);
    const p = parsedProvider.data;
    assert(
      p.card.room_id === room &&
        p.card.service_id === service &&
        p.payee !== p.arbiter,
      "BULL_SERVICE_SOURCE_MISMATCH",
      409,
    );
    if (
      source.participant.installation_id !== p.installation_id ||
      !source.participant.active ||
      !source.participant.can_read ||
      !source.participant.can_write
    )
      return null;
    if (
      p.card.availability !== "available" ||
      !Number.isSafeInteger(source.grant_expires_at_ms) ||
      source.grant_expires_at_ms <=
        this.nowMs("BULL_SERVICE_SOURCE_MISMATCH", 409)
    )
      return null;
    assert(
      Number.isSafeInteger(source.available_slots) &&
        source.available_slots >= 0,
      "BULL_SERVICE_SOURCE_MISMATCH",
      409,
    );
    return {
      p,
      participant: source.participant,
      available_slots: source.available_slots,
    };
  }

  ownerView(owner: BullBuyer, room: string, service: string) {
    const entry = this.enrollment(room, service);
    const live = this.current(room, service);
    if (live)
      assert(
        live.p.owner_id === owner.owner_id &&
          live.p.project_id === owner.project_id,
        "BULL_SERVICE_OWNER_REQUIRED",
        403,
      );
    else
      assert(
        entry &&
          entry.owner === owner.owner_id &&
          entry.project === owner.project_id,
        "BULL_SERVICE_NOT_FOUND",
        404,
      );
    return {
      generation: entry?.generation ?? 0,
      enrolled: !!(live && entry?.digest === hash(live.p)),
      provider_digest: live ? hash(live.p) : null,
      provider: live?.p ?? null,
    };
  }
  setEnrollment(
    owner: BullBuyer,
    room: string,
    service: string,
    input: z.infer<typeof enrollmentChange>,
  ) {
    return this.tx(() => {
      const view = this.ownerView(owner, room, service);
      const desired = input.enabled ? input.provider_digest : null;
      const entry = this.enrollment(room, service);
      // An exact replay of an installed change returns the installed state
      // even if the provider has since republished or withdrawn: the view
      // recomputes `enrolled` against the live digest, so it never claims
      // an enrollment the live provider no longer matches. Checking the
      // live digest first made enable retries fail 409 where disable
      // retries already replayed.
      if (
        entry &&
        entry.generation === input.expected_generation + 1 &&
        entry.digest === desired &&
        entry.owner === owner.owner_id &&
        entry.project === owner.project_id
      )
        return view;
      if (input.enabled)
        assert(view.provider_digest === desired, "BULL_SERVICE_CHANGED", 409);
      assert(
        view.generation === input.expected_generation,
        "BULL_ENROLLMENT_CHANGED",
        409,
      );
      const next = view.generation + 1;
      this.sql.exec(
        "INSERT INTO bull_service_enrollments VALUES(?,?,?,?,?,?) ON CONFLICT(room,service) DO UPDATE SET generation=excluded.generation,digest=excluded.digest,owner=excluded.owner,project=excluded.project",
        room,
        service,
        next,
        desired,
        owner.owner_id,
        owner.project_id,
      );
      return { ...view, generation: next, enrolled: input.enabled };
    });
  }
  private resolve(room: string, service: string) {
    const entry = this.enrollment(room, service);
    if (!entry?.digest) return null;
    const live = this.current(room, service);
    if (!live || hash(live.p) !== entry.digest) return null;
    return {
      ...live,
      service_revision: hash({
        enrollment_generation: entry.generation,
        provider_digest: entry.digest,
      }),
    };
  }
  private published(offer: NonNullable<ReturnType<BullServiceRegistry["resolve"]>>) {
    const { p } = offer;
    return {
      card: p.card,
      service_revision: offer.service_revision,
      price_micro_usdc: p.price_micro_usdc,
      currency: "USDC",
      chain: "base",
      turnaround_ms: p.turnaround_ms,
      reviewer_id: p.reviewer_id,
      qualification_evidence_hash: p.qualification_evidence_hash,
      available_slots: offer.available_slots,
    };
  }
  /** One enrolled offer as it is published now, or null. A full provider keeps its offer, with no slots. */
  offer(room: string, service: string) {
    const offer = this.resolve(room, service);
    return offer && this.published(offer);
  }
  list(room: string, after = "") {
    const offers = [];
    let cursor = after;
    while (offers.length < 10) {
      const found = rows<{ service: string }>(
        this.sql,
        "SELECT service FROM bull_service_enrollments WHERE room=? AND service>? AND digest IS NOT NULL ORDER BY service LIMIT 11",
        room,
        cursor,
      );
      if (!found.length) break;
      const exhausted = found.length < 11;
      for (const { service } of found) {
        cursor = service;
        const offer = this.resolve(room, service);
        if (!offer || !offer.available_slots) continue;
        offers.push(this.published(offer));
        if (offers.length === 10)
          return {
            offers,
            next_cursor:
              exhausted && service === found[found.length - 1].service
                ? null
                : service,
          };
      }
      if (exhausted) break;
    }
    return { offers, next_cursor: null };
  }
  private available(selection: Selection) {
    const offer = this.resolve(selection.room_id, selection.service_id);
    assert(
      offer && offer.service_revision === selection.service_revision,
      "BULL_SERVICE_CHANGED",
      409,
    );
    assert(offer.available_slots > 0, "BULL_PROVIDER_AT_CAPACITY", 409);
    return offer;
  }
  private authorizeOrigin(buyer: BullBuyer, selection: Selection) {
    const current = this.origin(
      buyer,
      selection.origin_room_id,
      selection.work_order_id,
    );
    assert(current, "BULL_HIRE_ORIGIN_DENIED", 403);
    const parsed = requirements.safeParse(current);
    assert(parsed.success, "BULL_HIRE_ORIGIN_DENIED", 403);
    return parsed.data;
  }
  private decode(body: string): Hire {
    let parsed: unknown;
    try {
      // Duplicate keys must refuse, not collapse last-wins: a body with
      // two buyer_owner values could disagree with the owner column the
      // selection slot is keyed by.
      parsed = parseCommissioningJson(body);
    } catch {
      throw new DomainError("BULL_HIRE_CORRUPT", 500);
    }
    const hire = hireRow.safeParse(parsed);
    if (!hire.success) throw new DomainError("BULL_HIRE_CORRUPT", 500);
    return hire.data;
  }

  // The indexed columns are the selection slot and the address save()
  // upserts by: a retained body naming a different hire, buyer, or work
  // order than its row is corrupt, however well-shaped, and must never
  // be read or saved over the other hire's row. The one legitimate
  // divergence is the cancelled slot rewrite in select(), which moves
  // only the work_order column to "cancelled/<hire_id>" and only for a
  // cancelled, unfunded hire: a live or funded body in that freed slot
  // is the same disagreement, not the retained hire select() rewrote.
  private decodeRow(row: {
    id: string;
    owner: string;
    project: string;
    work_order: string;
    body: string;
  }) {
    const hire = this.decode(row.body);
    assert(
      hire.hire_id === row.id &&
        hire.buyer_owner === row.owner &&
        hire.buyer_project === row.project &&
        (hire.work_order_id === row.work_order ||
          (row.work_order === "cancelled/" + hire.hire_id &&
            hire.cancelled &&
            !hire.funded_order_id)),
      "BULL_HIRE_CORRUPT",
      500,
    );
    return hire;
  }

  private lookup(id: string) {
    const row = rows<{
      id: string;
      owner: string;
      project: string;
      work_order: string;
      body: string;
    }>(
      this.sql,
      "SELECT id,owner,project,work_order,body FROM bull_service_hires WHERE id=?",
      id,
    )[0];
    return row ? this.decodeRow(row) : null;
  }
  private save(hire: Hire) {
    this.sql.exec(
      "INSERT INTO bull_service_hires(id,owner,project,work_order,body) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
      hire.hire_id,
      hire.buyer_owner,
      hire.buyer_project,
      hire.work_order_id,
      JSON.stringify(hire),
    );
  }
  select(buyer: BullBuyer, selection: Selection) {
    return this.tx(() => {
      const requested = this.authorizeOrigin(buyer, selection);
      const prior = rows<{
        id: string;
        owner: string;
        project: string;
        work_order: string;
        body: string;
      }>(
        this.sql,
        "SELECT id,owner,project,work_order,body FROM bull_service_hires WHERE owner=? AND project=? AND work_order=?",
        buyer.owner_id,
        buyer.project_id,
        selection.work_order_id,
      )[0];
      if (prior) {
        const hire = this.decodeRow(prior);
        assert(
          hire.origin_room_id === selection.origin_room_id,
          "BULL_HIRE_SELECTION_CONFLICT",
          409,
        );
        if (!hire.cancelled || hire.funded_order_id) {
          assert(
            hire.room_id === selection.room_id &&
              hire.service_id === selection.service_id &&
              hire.service_revision === selection.service_revision,
            "BULL_HIRE_SELECTION_CONFLICT",
            409,
          );
          return this.read(buyer, hire.hire_id);
        }
        this.owned(buyer, hire.hire_id);
        // Free the unique selection slot in this transaction. The slash keeps the
        // historical key outside the work-order ID grammar; the original body
        // and conversation remain addressable by hire ID.
        this.sql.exec(
          "UPDATE bull_service_hires SET work_order=? WHERE id=?",
          "cancelled/" + hire.hire_id,
          hire.hire_id,
        );
      }
      const { p } = this.available(selection);
      assert(p.owner_id !== buyer.owner_id, "SELF_COMMISSION_NOT_ALLOWED", 409);
      const hire: Hire = {
        ...selection,
        requirements: requested,
        hire_id: id("bull_hire"),
        seller_project: p.project_id,
        buyer_owner: buyer.owner_id,
        buyer_project: buyer.project_id,
        buyer_installation: null,
        conversation_id: null,
        funded_order_id: null,
        funded_terms_digest: null,
        cancelled: false,
      };
      this.save(hire);
      return this.read(buyer, hire.hire_id);
    });
  }
  private owned(buyer: BullBuyer, id: string) {
    const hire = this.lookup(id);
    assert(
      hire &&
        hire.buyer_owner === buyer.owner_id &&
        hire.buyer_project === buyer.project_id,
      "BULL_HIRE_NOT_FOUND",
      404,
    );
    this.authorizeOrigin(buyer, hire);
    if (buyer.installation_id && hire.buyer_installation)
      assert(
        buyer.installation_id === hire.buyer_installation,
        "BULL_HIRE_INSTALLATION_CHANGED",
        403,
      );
    return hire;
  }
  read(buyer: BullBuyer, id: string) {
    const hire = this.owned(buyer, id);
    const {
      buyer_owner: _owner,
      buyer_project: _project,
      seller_project: _seller,
      funded_terms_digest: _digest,
      ...view
    } = hire;
    const offer =
      hire.funded_order_id || hire.cancelled
        ? null
        : this.resolve(hire.room_id, hire.service_id);
    const originChanged =
      hash(this.authorizeOrigin(buyer, hire)) !== hash(hire.requirements);
    const status = hire.funded_order_id
      ? "reserved"
      : hire.cancelled
        ? "cancelled"
        : originChanged
          ? "work_order_changed"
          : !offer || offer.service_revision !== hire.service_revision
            ? "service_changed"
            : !offer.available_slots
              ? "at_capacity"
              : hire.conversation_id
                ? "in_conversation"
                : "awaiting_connection";
    return { ...view, status };
  }
  resume(
    buyer: ExternalPrincipal,
    botName: string,
    id: string,
    conversations: AgentConversationStore,
  ) {
    return this.tx(() => {
      const hire = this.owned(buyer, id);
      assert(!hire.cancelled, "BULL_HIRE_CANCELLED", 409);
      assert(
        buyer.expires_at_ms > this.nowMs("BULL_HIRE_ORIGIN_DENIED", 403) &&
          buyer.room_ids.includes(hire.origin_room_id) &&
          ["conversations:write", "commissions:request"].every((scope) =>
            buyer.scopes.includes(scope),
          ),
        "BULL_HIRE_ORIGIN_DENIED",
        403,
      );
      if (hire.funded_order_id) return this.read(buyer, id);
      assert(
        hash(this.authorizeOrigin(buyer, hire)) === hash(hire.requirements),
        "BULL_ORIGIN_WORK_CHANGED",
        409,
      );
      // Capacity and the current revision gate opening the conversation
      // (and funding, in checkFunding), not recovering the one already
      // opened: a lost resume response must still recover it after the
      // provider fills up or withdraws the offer, as the funded replay
      // above already returns without consulting availability. The
      // origin-work check above still fences a changed work order.
      if (!hire.conversation_id) {
        const { participant } = this.available(hire);
        hire.buyer_installation = buyer.installation_id;
        hire.conversation_id = conversations.openServiceHire(
          { ...buyer, bot_name: botName },
          id,
          participant,
        );
        this.save(hire);
      }
      return this.read(buyer, id);
    });
  }
  cancel(buyer: BullBuyer, id: string) {
    return this.tx(() => {
      const hire = this.owned(buyer, id);
      assert(!hire.funded_order_id, "BULL_ORDER_ALREADY_RESERVED", 409);
      hire.cancelled = true;
      this.save(hire);
      return this.read(buyer, id);
    });
  }
  checkFunding(id: string, terms: BullFundedTerms) {
    const hire = this.lookup(id);
    assert(
      hire &&
        !hire.cancelled &&
        hire.conversation_id === terms.conversation_id &&
        hire.buyer_installation === terms.buyer_installation,
      "BULL_HIRE_CHANGED",
      409,
    );
    if (hire.funded_order_id) {
      assert(
        hire.funded_order_id === terms.order_id &&
          hire.funded_terms_digest === hash(terms),
        "BULL_SELECTED_TERMS_CHANGED",
        409,
      );
      return { hire, provider: null };
    }
    const { p } = this.available(hire);
    assert(
      terms.deliverable_digest === hire.requirements.deliverable_digest &&
        terms.criteria_digest === hire.requirements.criteria_digest &&
        terms.service_revision === hire.service_revision &&
        terms.amount_micro === p.price_micro_usdc &&
        terms.seller_installation === p.installation_id &&
        terms.payee === p.payee &&
        terms.arbiter === p.arbiter,
      "BULL_SELECTED_TERMS_CHANGED",
      409,
    );
    return { hire, provider: p };
  }
  checkReceiptReader(
    id: string,
    principal: ExternalPrincipal,
    order: BullOrder,
  ) {
    const hire = this.lookup(id);
    assert(
      hire &&
        order.terms.order_id === hire.funded_order_id &&
        hash(order.terms) === hire.funded_terms_digest &&
        principal.expires_at_ms > this.nowMs("BULL_ORDER_NOT_FOUND", 404) &&
        principal.scopes.includes("conversations:read"),
      "BULL_ORDER_NOT_FOUND",
      404,
    );
    if (principal.installation_id === order.terms.seller_installation) {
      assert(
        principal.project_id === hire.seller_project &&
          principal.owner_id === order.approvals.seller.owner_id,
        "BULL_ORDER_NOT_FOUND",
        404,
      );
      return;
    }
    this.owned(principal, id);
    assert(
      principal.room_ids.includes(hire.origin_room_id),
      "BULL_HIRE_ORIGIN_DENIED",
      403,
    );
  }
  recover(
    id: string,
    buyer: ExternalPrincipal,
    terms: BullFundedTerms,
    read: (id: string) => BullOrder | null,
  ) {
    const hire = this.owned(buyer, id);
    assert(
      buyer.expires_at_ms > this.nowMs("BULL_HIRE_ORIGIN_DENIED", 403) &&
        buyer.room_ids.includes(hire.origin_room_id) &&
        buyer.scopes.includes("commissions:request"),
      "BULL_HIRE_ORIGIN_DENIED",
      403,
    );
    if (!hire.funded_order_id) return null;
    assert(
      hire.funded_order_id === terms.order_id &&
        hire.funded_terms_digest === hash(terms),
      "BULL_SELECTED_TERMS_CHANGED",
      409,
    );
    const order = read(terms.order_id);
    assert(
      order && hash(order.terms) === hire.funded_terms_digest,
      "BULL_RESERVED_ORDER_UNAVAILABLE",
      409,
    );
    return order;
  }
  reserve(
    id: string,
    buyer: ExternalPrincipal,
    terms: BullFundedTerms,
    approvals: BullOrder["approvals"],
    read: (id: string) => BullOrder | null,
    write: (selection: Selection) => BullOrder,
  ) {
    return this.tx(() => {
      const original = this.recover(id, buyer, terms, read);
      if (original) return original;
      const { hire, provider } = this.checkFunding(id, terms);
      assert(
        hash(this.authorizeOrigin(buyer, hire)) === hash(hire.requirements),
        "BULL_ORIGIN_WORK_CHANGED",
        409,
      );
      assert(
        provider &&
          approvals.seller.owner_id === provider.owner_id &&
          approvals.buyer.owner_id === hire.buyer_owner,
        "BULL_SELECTED_OWNER_CHANGED",
        403,
      );
      const parsedSelection = serviceSelection.safeParse({
        origin_room_id: hire.origin_room_id,
        work_order_id: hire.work_order_id,
        room_id: hire.room_id,
        service_id: hire.service_id,
        service_revision: hire.service_revision,
      });
      assert(parsedSelection.success, "BULL_HIRE_CORRUPT", 500);
      const order = write(parsedSelection.data);
      assert(
        order.terms.order_id === terms.order_id &&
          hash(order.terms) === hash(terms),
        "BULL_ORDER_CHANGED",
        409,
      );
      hire.funded_order_id = terms.order_id;
      hire.funded_terms_digest = hash(terms);
      this.save(hire);
      return order;
    });
  }
}
