import {
  assessBullRoomCoverage,
  bullCoverageCatalogue,
  type BullCoverageReader,
} from "../src/external-work/bull-room-coverage";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect } from "vitest";
import { hash } from "../src/common";
import {
  BullServiceRegistry,
  type BullProviderSource,
  type BullBuyer,
} from "../src/external-work/bull-services";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
} from "../src/external-work/bull-funded-order";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const now = 1800000000000;
const wallet = (value: string) => "0x" + value.repeat(40);
const seller = {
  owner_id: "seller-owner",
  project_id: "seller-project",
  installation_id: "seller",
};
const buyer: ExternalPrincipal = {
  owner_id: "buyer-owner",
  project_id: "buyer-project",
  installation_id: "buyer",
  grant_id: "grant",
  grant_epoch: 1,
  bot_id: "bot",
  room_ids: ["origin"],
  job_ids: [],
  scopes: [
    "offers:read",
    "conversations:read",
    "conversations:write",
    "commissions:request",
  ],
  expires_at_ms: now + 1000,
};
const request = {
  deliverable: "A report on the selected capture",
  criteria: ["Reproduce the exact report"],
};
const enrolledPath = "/bull-services/engineering/service.review/enrollment";
const servicePath = "/bull-services/engineering";
const hiresPath = "/bull-service-hires";
let directory: string,
  sql: TestSql,
  registry: BullServiceRegistry,
  conversations: AgentConversationStore,
  journal: BullFundedOrderStore;
let source: BullProviderSource | null,
  requester: BullBuyer,
  operator: BullBuyer,
  installation: ExternalPrincipal;
let originAvailable: boolean, originDeliverable: string;
let approvalsHook: (terms: BullFundedTerms) => void;
const proposal = {
  title: "Engineering review",
  summary: "Verify compatibility",
  deliverable: request.deliverable,
  acceptance_criteria: request.criteria,
  proposed_micro_usdc: "25000000",
};
function open() {
  sql = new TestSql();
  sql.db.close();
  sql.db = new DatabaseSync(join(directory, "hire.sqlite"));
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const lookup = (room: string, service: string) => {
    if (!source || room !== "engineering" || service !== "service.review")
      return null;
    const held = [...sql.exec<{ n: number }>("SELECT COUNT(*) n FROM holds")][0]
      .n;
    return {
      ...source,
      available_slots: Math.max(0, source.available_slots - held),
    };
  };
  registry = new BullServiceRegistry(
    sql,
    tx,
    lookup,
    (actor, room, workOrder) =>
      originAvailable &&
      actor.owner_id === buyer.owner_id &&
      room === "origin" &&
      ["order1", "order2"].includes(workOrder)
        ? {
            deliverable_digest: hash(originDeliverable),
            criteria_digest: hash(request.criteria),
          }
        : null,
    () => now,
  );
  conversations = new AgentConversationStore(sql, tx, () => now);
  journal = new BullFundedOrderStore(sql, tx, () => now);
  sql.exec("CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY)");
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bull-service-"));
  requester = { owner_id: buyer.owner_id, project_id: buyer.project_id };
  operator = seller;
  installation = buyer;
  originAvailable = true;
  originDeliverable = request.deliverable;
  approvalsHook = () => {};
  source = {
    provider: {
      ...seller,
      grant_id: "seller-grant",
      grant_epoch: 1,
      publication_hash: hash("published-owner-service-v1"),
      card: {
        schema_version: "room_service.v1",
        service_id: "service.review",
        room_id: "engineering",
        version: 1,
        name: "Engineering review",
        description: "One accepted compatibility report",
        contact_public_agent_id: "public-engineer",
        offer_id: "offer",
        offer_version: 1,
        agent_version: 1,
        capability: "review",
        input_schema: "brief_v1",
        output_schemas: ["report_v1"],
        max_request_bytes: 1024,
        max_run_micro_usd: "1000",
        cancellation_terms_hash: hash("cancellation"),
        availability: "available",
        unavailable_reason: null,
      },
      payee: wallet("2"),
      arbiter: wallet("3"),
      chain: "base",
      currency: "USDC",
      price_micro_usdc: "25000000",
      turnaround_ms: 3600000,
      reviewer_id: "reviewer-public",
      qualification_evidence_hash: hash("evidence"),
    },
    participant: {
      installation_id: "seller",
      bot_name: "Engineer",
      active: true,
      can_read: true,
      can_write: true,
    },
    available_slots: 1,
    grant_expires_at_ms: now + 5000,
  };
  open();
});
afterEach(() => {
  sql.db.close();
  rmSync(directory, { recursive: true, force: true });
});
type Ports = Parameters<typeof routeAgentConversations>[1];
async function call(
  path: string,
  body?: unknown,
  override: Partial<Ports> = {},
) {
  const req = new Request(
    "https://spawn.test/api/v1/external-work/conversations" + path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const ports: Ports = {
    enabled: true,
    store: conversations,
    authorize: async () => installation,
    installation: async (p) => ({ ...p, bot_name: "Buyer" }),
    directory: async () => [],
    participant: async () => source!.participant,
    bullServices: {
      registry,
      owner: async () => operator,
      buyer: async () => requester,
      read: (id) => journal.read(id),
      reserve: (terms, approvals) => {
        sql.exec("INSERT INTO holds VALUES(?)", terms.order_id);
        return journal.reserve(terms, approvals);
      },
    },
    bullOrders: {
      read: (id) => journal.read(id),
      approvals: async (_p, terms) => {
        approvalsHook(terms);
        const approval = (role: "buyer" | "seller") => ({
          role,
          owner_id: role + "-owner",
          installation_id: role,
          wallet: role === "buyer" ? terms.payer : terms.payee,
          order_digest: hash(terms),
          receipt_id: role + "-approval",
        });
        return { buyer: approval("buyer"), seller: approval("seller") };
      },
      reserve: () => {
        throw Error("selected order bypassed service registry");
      },
    },
    ...override,
  };
  const response = await routeAgentConversations(req, ports);
  expect(response?.status).toBe(200);
  return ((await response!.json()) as { data: any }).data;
}
async function enroll(expected = 0) {
  const view = await call(enrolledPath);
  return call(enrolledPath, {
    enabled: true,
    expected_generation: expected,
    provider_digest: view.provider_digest,
  });
}
async function select(workOrder = "order1") {
  const listing = (await call(servicePath)).offers[0];
  return call(hiresPath, {
    origin_room_id: "origin",
    work_order_id: workOrder,
    room_id: "engineering",
    service_id: "service.review",
    service_revision: listing.service_revision,
  });
}
const resume = (id: string) => call(hiresPath + "/" + id + "/resume", {});
function reopen() {
  sql.db.close();
  open();
}
async function agreed(hire: any, proposalInput = proposal) {
  const convo = await call("/" + hire.conversation_id);
  const buyerActor = { ...buyer, bot_name: "Buyer" };
  const ids = {
    conversation_id: convo.conversation_id,
    transcript_hash: convo.transcript_hash,
  };
  conversations.agree(buyerActor, ids);
  conversations.agree({ ...seller, room_ids: [], bot_name: "Engineer" }, ids);
  const draft = conversations.draft(buyerActor, {
    ...ids,
    idempotency_key: "draft-" + hire.hire_id,
    proposal: proposalInput,
  }).draft!;
  return {
    ...ids,
    draft_id: draft.draft_id,
    chain: "base",
    payer: wallet("1"),
    payee: wallet("2"),
    arbiter: wallet("3"),
    expiry_hours: 1,
    allow_bull_quote: true,
    service_revision: hire.service_revision,
    expires_at_seconds: now / 1000 + 3600,
    max_protocol_fee_wei: "1000",
    max_gas_cost_wei: "2000",
  };
}

it("rejects malformed and duplicate Bull list cursors with DomainError 422", async () => {
  await enroll();
  expect((await call(servicePath + "?after=service.review")).offers).toEqual([]);
  await expect(call(servicePath + "?after=bad!")).rejects.toMatchObject({
    code: "INVALID_EXTERNAL_REQUEST",
    status: 422,
  });
  await expect(
    call(servicePath + "?after=service.review&after=service.review"),
  ).rejects.toMatchObject({ code: "INVALID_EXTERNAL_REQUEST", status: 422 });
});

it("fills a Bull list page past stale enrollments instead of returning an underfilled page", async () => {
  await enroll();
  for (let i = 1; i <= 11; i++)
    sql.exec(
      "INSERT INTO bull_service_enrollments VALUES('engineering',?,1,?,'seller-owner','seller-project')",
      "a" + String(i).padStart(2, "0"),
      hash("stale"),
    );
  const page = await call(servicePath);
  expect(page.offers.map((o: any) => o.card.service_id)).toEqual([
    "service.review",
  ]);
  expect(page.next_cursor).toBeNull();
});

it("requires affirmative owner enrollment and keeps reenrollment, withdrawal and forks distinct", async () => {
  expect(await call(servicePath)).toEqual({ offers: [], next_cursor: null });
  await expect(
    call(servicePath, undefined, { bullServices: undefined }),
  ).rejects.toThrow("NOT_FOUND");
  operator = { ...seller, project_id: "new-fork" };
  await expect(enroll()).rejects.toThrow("BULL_SERVICE_OWNER_REQUIRED");
  operator = seller;
  const view = await enroll();
  expect(
    await call(enrolledPath, {
      enabled: true,
      expected_generation: 0,
      provider_digest: view.provider_digest,
    }),
  ).toEqual(view);
  const original = (await call(servicePath)).offers[0];
  expect(original).toMatchObject({
    currency: "USDC",
    price_micro_usdc: "25000000",
    available_slots: 1,
  });
  expect(JSON.stringify(original)).not.toContain(seller.owner_id);
  const hire = await select();
  expect(hire.status).toBe("awaiting_connection");
  expect(
    (await call(enrolledPath, { enabled: false, expected_generation: 1 }))
      .enrolled,
  ).toBe(false);
  await expect(
    call(enrolledPath, {
      enabled: true,
      expected_generation: 0,
      provider_digest: view.provider_digest,
    }),
  ).rejects.toThrow("BULL_ENROLLMENT_CHANGED");
  await enroll(2);
  expect((await call(servicePath)).offers[0].service_revision).not.toBe(
    original.service_revision,
  );
  expect((await call(hiresPath + "/" + hire.hire_id)).status).toBe(
    "service_changed",
  );
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_SERVICE_CHANGED");
  source!.provider.grant_epoch++;
  expect((await call(servicePath)).offers).toEqual([]);
});
it("replays an installed enable after the provider republishes or withdraws", async () => {
  const view = await enroll();
  const replay = {
    enabled: true,
    expected_generation: 0,
    provider_digest: view.provider_digest,
  };
  // The provider republishes (new digest) before the enable response is
  // retried: the exact replay returns the installed generation instead of
  // failing BULL_SERVICE_CHANGED, and enrolled is recomputed against the
  // live digest so it does not claim the stale enrollment still matches.
  source!.provider.grant_epoch++;
  const republished = await call(enrolledPath, replay);
  expect(republished.generation).toBe(1);
  expect(republished.enrolled).toBe(false);
  expect(republished.provider_digest).not.toBe(view.provider_digest);
  // A non-replay enable naming the stale digest is still refused.
  await expect(
    call(enrolledPath, { ...replay, expected_generation: 1 }),
  ).rejects.toThrow("BULL_SERVICE_CHANGED");
  // The same exact replay also returns the installed state after the
  // provider withdraws entirely.
  source = null;
  expect(await call(enrolledPath, replay)).toMatchObject({
    generation: 1,
    enrolled: false,
    provider_digest: null,
    provider: null,
  });
});
it("refuses a broken clock with the call site's typed error", async () => {
  await enroll();
  const hire = await select();
  const withClock = (clock: unknown) =>
    new BullServiceRegistry(
      sql,
      (fn) => sql.transaction(fn),
      () => source,
      () => ({
        deliverable_digest: hash(request.deliverable),
        criteria_digest: hash(request.criteria),
      }),
      clock as () => number,
    );
  // Non-finite, non-integer, non-positive, unsafe, non-number, throwing,
  // and non-function clocks all surface as the typed source-mismatch
  // error on the provider read, never as a raw clock exception or a
  // silently expired grant.
  for (const clock of [
    () => Number.NaN,
    () => Number.POSITIVE_INFINITY,
    () => 0,
    () => -1,
    () => 1.5,
    () => Number.MAX_SAFE_INTEGER + 1,
    () => "now",
    () => {
      throw Error("clock exploded");
    },
    "not-a-function",
  ])
    expect(() =>
      withClock(clock).ownerView(seller, "engineering", "service.review"),
    ).toThrow(
      expect.objectContaining({
        code: "BULL_SERVICE_SOURCE_MISMATCH",
        status: 409,
      }),
    );
  // The same validation maps to the resume call site's own error.
  for (const clock of [
    () => Number.NaN,
    () => {
      throw Error("clock exploded");
    },
  ])
    expect(() =>
      withClock(clock).resume(buyer, "Buyer", hire.hire_id, conversations),
    ).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_ORIGIN_DENIED", status: 403 }),
    );
  // A valid clock still reads the provider (control).
  expect(
    withClock(() => now).ownerView(seller, "engineering", "service.review")
      .enrolled,
  ).toBe(true);
});
it("refuses a malformed provider price as a typed mismatch, not a raw parse error", () => {
  // The refine must never hand non-digits to BigInt: every malformed or
  // non-positive price is the typed BULL_SERVICE_SOURCE_MISMATCH the
  // caller asserts, including values the money regex already rejected.
  for (const price of ["abc", "1.25", "1e6", "-5", " 1", "", "0", "01"]) {
    source!.provider.price_micro_usdc = price;
    expect(() =>
      registry.ownerView(seller, "engineering", "service.review"),
    ).toThrow(
      expect.objectContaining({
        code: "BULL_SERVICE_SOURCE_MISMATCH",
        status: 409,
      }),
    );
  }
  // Positive prices at both ends of the accepted range still read.
  for (const price of ["1", "25000000", "9999999999999999999"]) {
    source!.provider.price_micro_usdc = price;
    expect(
      registry.ownerView(seller, "engineering", "service.review").provider
        ?.price_micro_usdc,
    ).toBe(price);
  }
});
it.each(["same", "re-enrolled"])(
  "selects the %s offer after cancellation and restart while retaining the old hire",
  async (offer) => {
    await enroll();
    const original = await resume((await select()).hire_id);
    const cancelPath = hiresPath + "/" + original.hire_id + "/cancel";
    const cancelled = await call(cancelPath, {});
    reopen();
    if (offer === "re-enrolled") {
      await call(enrolledPath, { enabled: false, expected_generation: 1 });
      await enroll(2);
    }
    const replacement = await select();
    expect(replacement).toMatchObject({
      work_order_id: original.work_order_id,
      status: "awaiting_connection",
      conversation_id: null,
    });
    expect(replacement.hire_id).not.toBe(original.hire_id);
    expect(replacement.service_revision === original.service_revision).toBe(
      offer === "same",
    );
    reopen();
    expect(await select()).toEqual(replacement);
    expect(await call(cancelPath, {})).toEqual(cancelled);
    await expect(resume(original.hire_id)).rejects.toThrow(
      "BULL_HIRE_CANCELLED",
    );
    const connected = await resume(replacement.hire_id);
    expect(connected.conversation_id).not.toBe(original.conversation_id);
  },
);
it("retains the exact work order across connection, cancellation, access denial and restart", async () => {
  await enroll();
  const one = await select(),
    two = await select("order2");
  expect((await select()).hire_id).toBe(one.hire_id);
  reopen();
  originAvailable = false;
  await expect(resume(one.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  originAvailable = true;
  source!.available_slots = 0;
  expect((await call(hiresPath + "/" + one.hire_id)).status).toBe(
    "at_capacity",
  );
  await expect(resume(one.hire_id)).rejects.toThrow(
    "BULL_PROVIDER_AT_CAPACITY",
  );
  source!.available_slots = 1;
  const result = await Promise.all([resume(one.hire_id), resume(one.hire_id)]);
  expect(result[0]).toEqual(result[1]);
  expect(result[0].work_order_id).toBe("order1");
  const second = await resume(two.hire_id);
  expect(second.conversation_id).not.toBe(result[0].conversation_id);
  installation = { ...buyer, installation_id: "different" };
  await expect(resume(one.hire_id)).rejects.toThrow(
    "BULL_HIRE_INSTALLATION_CHANGED",
  );
  installation = buyer;
  requester = { ...buyer, project_id: "another" };
  await expect(call(hiresPath + "/" + two.hire_id)).rejects.toThrow(
    "BULL_HIRE_NOT_FOUND",
  );
  requester = buyer;
  await call(hiresPath + "/" + two.hire_id + "/cancel", {});
  reopen();
  await expect(resume(two.hire_id)).rejects.toThrow("BULL_HIRE_CANCELLED");
  originDeliverable = "changed";
  expect((await call(hiresPath + "/" + one.hire_id)).status).toBe(
    "work_order_changed",
  );
  await expect(resume(one.hire_id)).rejects.toThrow("BULL_ORIGIN_WORK_CHANGED");
});
it("recovers the opened conversation after capacity fills and the offer is withdrawn", async () => {
  await enroll();
  const connected = await resume((await select()).hire_id);
  expect(connected.status).toBe("in_conversation");
  // The bilateral conversation already exists: recovering it after a lost
  // response must not need a fresh provider slot, or the still-current
  // offer. Capacity and revision gate opening a conversation and funding
  // (checkFunding), not recovering the one already opened.
  source!.available_slots = 0;
  const atCapacity = await resume(connected.hire_id);
  expect(atCapacity.conversation_id).toBe(connected.conversation_id);
  expect(atCapacity.status).toBe("at_capacity");
  // A second work order with the previously advertised revision cannot use
  // recovery to acquire a fresh slot. The full provider's listing no longer
  // exposes a selectable offer, so use the already-known revision directly.
  await expect(call(hiresPath, {
    origin_room_id: "origin",
    work_order_id: "order2",
    room_id: "engineering",
    service_id: "service.review",
    service_revision: connected.service_revision,
  })).rejects.toThrow("BULL_PROVIDER_AT_CAPACITY");
  await call(enrolledPath, { enabled: false, expected_generation: 1 });
  const withdrawn = await resume(connected.hire_id);
  expect(withdrawn.conversation_id).toBe(connected.conversation_id);
  expect(withdrawn.status).toBe("service_changed");
});
it("reports invalid stored hire JSON on read and repeated selection", async () => {
  await enroll();
  const hire = await select();
  sql.db
    .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
    .run("{broken", hire.hire_id);
  expect(() => registry.read(requester, hire.hire_id)).toThrow(
    expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
  );
  expect(() =>
    registry.select(requester, {
      origin_room_id: "origin",
      work_order_id: "order1",
      room_id: "engineering",
      service_id: "service.review",
      service_revision: hire.service_revision,
    }),
  ).toThrow(
    expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
  );
});
it("reports a valid-JSON wrong-shape stored hire as BULL_HIRE_CORRUPT", async () => {
  await enroll();
  const hire = await select();
  for (const body of ["null", '"x"', "42", "true", "[]"]) {
    sql.db
      .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
      .run(body, hire.hire_id);
    expect(() => registry.read(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
    expect(() =>
      registry.select(requester, {
        origin_room_id: "origin",
        work_order_id: "order1",
        room_id: "engineering",
        service_id: "service.review",
        service_revision: hire.service_revision,
      }),
    ).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
  }
});


it("reports a stored hire body that disagrees with its row columns as BULL_HIRE_CORRUPT", async () => {
  await enroll();
  const hire = await select();
  const stored = sql.db
    .prepare("SELECT body FROM bull_service_hires WHERE id=?")
    .get(hire.hire_id) as { body: string };
  const valid = JSON.parse(stored.body);
  const selection = {
    origin_room_id: "origin",
    work_order_id: "order1",
    room_id: "engineering",
    service_id: "service.review",
    service_revision: hire.service_revision,
  };
  // A body naming another hire id must not be read, cancelled, or saved
  // over that other hire's row: save() upserts by the body's hire_id.
  for (const patch of [
    { hire_id: "bull_hire_other" },
    { buyer_owner: "other-owner" },
    { buyer_project: "other-project" },
    { work_order_id: "order2" },
  ]) {
    sql.db
      .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
      .run(JSON.stringify({ ...valid, ...patch }), hire.hire_id);
    expect(() => registry.read(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
    expect(() => registry.cancel(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
    expect(() => registry.select(requester, selection)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
  }
  expect(
    sql.db
      .prepare("SELECT COUNT(*) n FROM bull_service_hires WHERE id=?")
      .get("bull_hire_other"),
  ).toMatchObject({ n: 0 });
  // The cancelled-slot exception covers only the cancelled, unfunded
  // body select() actually rewrites: a live body, or a cancelled but
  // funded one, sitting in the freed slot is the same column/body
  // disagreement and must refuse instead of reading as a normal hire
  // whose slot may already have been re-selected.
  sql.db
    .prepare("UPDATE bull_service_hires SET work_order=? WHERE id=?")
    .run("cancelled/" + hire.hire_id, hire.hire_id);
  for (const patch of [
    { cancelled: false, funded_order_id: null },
    { cancelled: true, funded_order_id: "bull_order_funded" },
    { cancelled: false, funded_order_id: "bull_order_funded" },
  ]) {
    sql.db
      .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
      .run(JSON.stringify({ ...valid, ...patch }), hire.hire_id);
    expect(() => registry.read(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
    expect(() => registry.cancel(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
  }
  sql.db
    .prepare("UPDATE bull_service_hires SET work_order=? WHERE id=?")
    .run("order1", hire.hire_id);
  // The exact retained body still reads (control), including after the
  // cancelled slot rewrite that moves only the work_order column.
  sql.db
    .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
    .run(stored.body, hire.hire_id);
  expect(registry.read(requester, hire.hire_id).hire_id).toBe(hire.hire_id);
  expect(registry.cancel(requester, hire.hire_id).status).toBe("cancelled");
  expect(registry.select(requester, selection).hire_id).not.toBe(hire.hire_id);
  expect(registry.read(requester, hire.hire_id).status).toBe("cancelled");
});

it("binds original terms at reserve, rechecks changes during approval, and recovers once after restart", async () => {
  await enroll();
  const hire = await resume((await select()).hire_id);
  const funding = await agreed(hire);
  const route = "/" + hire.conversation_id + "/bull-funding-intent";
  await expect(
    call(route, funding, { bullServices: undefined }),
  ).rejects.toThrow("BULL_SERVICE_HOST_REQUIRED");
  for (const changed of [
    { payee: wallet("4") },
    { arbiter: wallet("4") },
    { service_revision: hash("other") },
  ])
    await expect(call(route, { ...funding, ...changed })).rejects.toThrow(
      "BULL_SELECTED_TERMS_CHANGED",
    );
  approvalsHook = () => {
    source!.available_slots = 0;
  };
  await expect(call(route, funding)).rejects.toThrow(
    "BULL_PROVIDER_AT_CAPACITY",
  );
  expect(journal.read(funding.draft_id)).toBeNull();
  source!.available_slots = 1;
  approvalsHook = () => {};
  const competitor = await resume((await select("order2")).hire_id);
  const otherFunds = await agreed(competitor);
  const orders = await Promise.all([
    call(route, funding),
    call(route, funding),
  ]);
  await expect(
    call("/" + competitor.conversation_id + "/bull-funding-intent", otherFunds),
  ).rejects.toThrow("BULL_PROVIDER_AT_CAPACITY");
  expect(orders[0]).toEqual(orders[1]);
  expect(orders[0].terms.order_id).toBe(funding.draft_id);
  reopen();
  source = null;
  approvalsHook = () => {
    throw Error("original requested new approvals");
  };
  expect(await call(route, funding)).toEqual(orders[0]);
  installation = { ...buyer, room_ids: [] };
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  await expect(
    call("/" + hire.conversation_id + "/bull-order"),
  ).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  installation = {
    ...buyer,
    scopes: ["conversations:read", "conversations:write"],
  };
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  installation = {
    ...buyer,
    ...seller,
    scopes: ["conversations:read"],
    room_ids: [],
  };
  expect(await call("/" + hire.conversation_id + "/bull-order")).toEqual(
    orders[0],
  );
  installation = { ...installation, project_id: "fork" };
  await expect(
    call("/" + hire.conversation_id + "/bull-order"),
  ).rejects.toThrow("BULL_ORDER_NOT_FOUND");
  installation = buyer;
  expect((await call(hiresPath + "/" + hire.hire_id)).status).toBe("reserved");
  expect([...sql.exec("SELECT id FROM holds")]).toEqual([
    { id: funding.draft_id },
  ]);
  await expect(
    call(hiresPath + "/" + hire.hire_id + "/cancel", {}),
  ).rejects.toThrow("BULL_ORDER_ALREADY_RESERVED");
});
it.each([
  { deliverable: "Different scope" },
  { proposed_micro_usdc: "1" },
  { acceptance_criteria: ["different"] },
])(
  "blocks an agreed draft that differs from the selected work or price",
  async (change) => {
    await enroll();
    const hire = await resume((await select()).hire_id);
    const funding = await agreed(hire, { ...proposal, ...change });
    await expect(
      call("/" + hire.conversation_id + "/bull-order-terms", funding),
    ).rejects.toThrow("BULL_SELECTED_TERMS_CHANGED");
  },
);

const atlas = bullCoverageCatalogue.parse(
  JSON.parse(
    readFileSync(
      new URL(
        "../../../backrooms/catalogue/bull-atlas.v1.json",
        import.meta.url,
      ),
      "utf8",
    ),
  ),
);

it("accounts for every released blueprint, stage and direction without assuming an installation", async () => {
  const report = await assessBullRoomCoverage(atlas);
  expect(report.rooms).toHaveLength(100);
  expect(atlas.rooms.flatMap((r) => r.stages)).toHaveLength(325);
  expect(report.rooms.flatMap((r) => r.stages)).toHaveLength(325);
  for (const room of report.rooms) {
    const definition = atlas.rooms.find((r) => r.id === room.id)!;
    expect(room.stages).toEqual(definition.stages.map((stage) => ({
      ...stage,
      status: "directory_not_checked",
      qualification_samples: [],
    })));
  }
  expect(report.directions).toHaveLength(101);
  expect(
    report.directions.filter((r) => r.target_kind === "native"),
  ).toHaveLength(23);
  expect(
    report.rooms.every(
      (r) => r.status === "directory_not_checked" && !r.qualified.length,
    ),
  ).toBe(true);
  expect(
    report.directions.every(
      (r) => r.recipient_status === "directory_not_checked",
    ),
  ).toBe(true);
  expect(
    report.rooms.filter((r) => r.assistance === "specialist_assisted"),
  ).toHaveLength(71);
  expect(
    report.rooms.filter((r) => r.assistance === "human_assisted"),
  ).toHaveLength(26);
  expect(
    report.rooms.filter((r) => r.assistance === "agent_work"),
  ).toHaveLength(3);
});

it("requires exact current publication and independent accepted sample through the mounted directory", async () => {
  const blueprint = atlas.rooms.find((r) => r.id === "SPLICE-01")!;
  const original = {
    schema: "bull_service_qualification.v1",
    definition_hash: blueprint.definition_hash,
    service_card_hash: hash(source!.provider.card),
    reviewer_id: source!.provider.reviewer_id,
    input_hash: hash("input"),
    artifact_hash: hash("selected output"),
    review_hash: hash("review receipt"),
    stages: blueprint.stages.map((s) => ({ ...s, receipt_hash: hash(s.id) })),
  };
  let sample = structuredClone(original);
  source!.provider.qualification_evidence_hash = hash(sample);
  await enroll();
  const reader: BullCoverageReader = {
    bindings: async (id, revision) =>
      id === blueprint.id && revision === blueprint.definition_hash
        ? ["engineering"]
        : [],
    page: async (room, after) =>
      call("/bull-services/" + room + (after ? "?after=" + after : "")),
    acceptedQualification: async (evidenceHash, scope) => {
      expect(scope.target_template_id).toBe(blueprint.id);
      expect(scope.room_id).toBe("engineering");
      expect(scope.enrollment_revision).toBeNull();
      expect(scope.definition_hash).toBe(blueprint.definition_hash);
      expect(scope.service_card_hash).toBe(hash(source!.provider.card));
      expect(scope.reviewer_id).toBe(source!.provider.reviewer_id);
      expect(scope.qualification_evidence_hash).toBe(evidenceHash);
      return sample;
    },
  };
  const lookup = async () =>
    (await assessBullRoomCoverage(atlas, reader)).rooms.find(
      (r) => r.id === blueprint.id,
    )!;
  const qualifiedRoom = await lookup();
  expect(qualifiedRoom.status).toBe("qualified_offer");
  expect(qualifiedRoom.stages).toEqual(blueprint.stages.map((stage) => ({
    ...stage,
    status: "qualified_offer",
    qualification_samples: [{
      ...qualifiedRoom.qualified[0],
      receipt_hash: hash(stage.id),
    }],
  })));
  let withheldDuringReview = false;
  const withdrawn = await assessBullRoomCoverage(atlas, {
    ...reader,
    acceptedQualification: async () => {
      withheldDuringReview = true;
      return sample;
    },
    operatorWithheld: async (id) => id === blueprint.id && withheldDuringReview,
  });
  expect(withdrawn.rooms.find((r) => r.id === blueprint.id)).toMatchObject({
    status: "operator_withheld",
    qualified: [],
  });
  expect(withdrawn.rooms.find((r) => r.id === blueprint.id)?.stages).toEqual(
    blueprint.stages.map((stage) => ({
      ...stage,
      status: "operator_withheld",
      qualification_samples: [],
    })),
  );
  reopen();
  expect((await lookup()).stages).toEqual(qualifiedRoom.stages);
  expect((await lookup()).qualified[0].service_revision).toBe(
    (await call(servicePath)).offers[0].service_revision,
  );
  sample.stages = sample.stages.filter((s) => s.evidence !== "video");
  const unverified = await lookup();
  expect(unverified.status).toBe("work_sample_unverified");
  expect(unverified.stages).toEqual(blueprint.stages.map((stage) => ({
    ...stage,
    status: "work_sample_unverified",
    qualification_samples: [],
  })));
  source!.provider.qualification_evidence_hash = hash(sample);
  await enroll(1);
  expect((await lookup()).status).toBe("work_sample_unverified");
  sample = {
    ...original,
    definition_hash: hash("another definition"),
    stages: original.stages,
  };
  source!.provider.qualification_evidence_hash = hash(sample);
  await enroll(2);
  expect((await lookup()).status).toBe("work_sample_unverified");
  source!.grant_expires_at_ms = now;
  const unavailable = await lookup();
  expect(unavailable.status).toBe("no_available_offer");
  expect(unavailable.stages.every((stage) =>
    stage.status === "no_available_offer" && stage.qualification_samples.length === 0,
  )).toBe(true);
  const other = (await assessBullRoomCoverage(atlas, reader)).rooms.find(
    (r) => r.id === "PORTAGE-79",
  )!;
  expect(other.status).toBe("no_visible_installation");
  const ownerReport = await assessBullRoomCoverage(atlas, {
    ...reader,
    operatorWithheld: async (id) => id === blueprint.id,
  });
  expect(ownerReport.rooms.find((r) => r.id === blueprint.id)?.status).toBe(
    "operator_withheld",
  );
});

it("follows empty filtered pages once per native directory and surfaces incomplete reads", async () => {
  let reads = 0;
  const reader: BullCoverageReader = {
    bindings: async () => [],
    page: async (_room, after) => {
      reads++;
      return { offers: [], next_cursor: after ? null : "room_next" };
    },
    acceptedQualification: async () => null,
  };
  const report = await assessBullRoomCoverage(atlas, reader);
  const nativeIds = new Set(
    report.directions
      .filter((r) => r.target_kind === "native")
      .map((r) => r.to),
  );
  expect(reads).toBe(nativeIds.size * 2);
  expect(
    report.directions.find((r) => r.to === "CLIPS-00")?.recipient_status,
  ).toBe("no_available_offer");
  await expect(
    assessBullRoomCoverage(atlas, {
      ...reader,
      page: async () => ({ offers: [], next_cursor: "same" }),
    }),
  ).rejects.toThrow("cursor");
  await expect(
    assessBullRoomCoverage(atlas, {
      ...reader,
      page: async () => {
        throw Error("directory offline");
      },
    }),
  ).rejects.toThrow("directory offline");
  await expect(
    assessBullRoomCoverage({
      ...atlas,
      rooms: [...atlas.rooms, atlas.rooms[0]],
    }),
  ).rejects.toThrow("Duplicate");
  await expect(
    assessBullRoomCoverage({
      ...atlas,
      rooms: [
        {
          ...atlas.rooms[0],
          exchanges: [{ target: "invisible", request: "no target" }],
        },
      ],
    }),
  ).rejects.toThrow("Unknown exchange target");
});

it("reads hosted template discovery while binding each public card to its installed room and both revisions", async () => {
  const blueprint = atlas.rooms.find((r) => r.id === "PORTAGE-79")!;
  await enroll();
  const listed = (await registry.list("engineering")).offers[0];
  const card = { ...listed.card, room_id: blueprint.id };
  const sample = {
    schema: "bull_service_qualification.v1",
    definition_hash: blueprint.definition_hash,
    service_card_hash: hash(card),
    reviewer_id: listed.reviewer_id,
    input_hash: hash("work"),
    artifact_hash: hash("result"),
    review_hash: hash("review"),
    stages: blueprint.stages.map((s) => ({ ...s, receipt_hash: hash(s) })),
  };
  const published = {
    ...listed,
    card,
    target_template_id: blueprint.id,
    room_id: "room_accepted_install",
    room_source: "materialized_blueprint" as const,
    definition_hash: blueprint.definition_hash,
    service_revision: hash("native published revision"),
    enrollment_revision: listed.service_revision,
    qualification_evidence_hash: hash(sample),
  };
  const latch = atlas.native_targets.find((t) => t.id === "LATCH-03")!;
  const native = {
    ...published,
    card: { ...card, room_id: latch.id },
    target_template_id: latch.id,
    room_id: latch.room_id,
    room_source: "published_native_room" as const,
    definition_hash: hash("native directory"),
  };
  const seen = new Set<string>();
  let allowSample = true;
  const inspect = (includeUnknownCapacity = false) =>
    assessBullRoomCoverage(atlas, {
      discover: async (target, after) => {
        seen.add(target);
        const offers =
          target === blueprint.id
            ? includeUnknownCapacity
              ? [published, { ...published, available_slots: null }]
              : [published]
            : target === latch.id
              ? [native]
              : [];
        return after
          ? { offers, next_cursor: null }
          : { offers: [], next_cursor: "next" };
      },
      acceptedQualification: async (evidenceHash, scope) => {
        expect(Object.isFrozen(scope)).toBe(true);
        expect(scope).toEqual({
          target_template_id: blueprint.id,
          room_id: published.room_id,
          definition_hash: blueprint.definition_hash,
          service_id: card.service_id,
          service_revision: published.service_revision,
          enrollment_revision: published.enrollment_revision,
          service_card_hash: hash(card),
          reviewer_id: published.reviewer_id,
          qualification_evidence_hash: hash(sample),
        });
        expect(evidenceHash).toBe(scope.qualification_evidence_hash);
        return allowSample ? sample : null;
      },
    });
  let report = await inspect();
  expect(seen.size).toBe(108);
  expect(report.rooms.find((r) => r.id === blueprint.id)?.qualified).toEqual([
    {
      room_id: published.room_id,
      service_id: card.service_id,
      service_revision: published.service_revision,
      enrollment_revision: published.enrollment_revision,
      qualification_evidence_hash: hash(sample),
    },
  ]);
  expect(
    report.directions.find((d) => d.from === blueprint.id && d.to === latch.id)
      ?.recipient_status,
  ).toBe("listed_native_offer");
  const qualifiedRoom = report.rooms.find((r) => r.id === blueprint.id)!;
  expect(qualifiedRoom.stages).toEqual(blueprint.stages.map((stage) => ({
    ...stage,
    status: "qualified_offer",
    qualification_samples: [{
      ...qualifiedRoom.qualified[0],
      receipt_hash: hash(stage),
    }],
  })));
  const incompleteRoom = (await inspect(true)).rooms.find((r) => r.id === blueprint.id)!;
  expect(incompleteRoom.status).toBe("census_incomplete");
  expect(incompleteRoom.qualified).toEqual(qualifiedRoom.qualified);
  expect(incompleteRoom.stages).toEqual(blueprint.stages.map((stage) => ({
    ...stage,
    status: "census_incomplete",
    qualification_samples: [],
  })));
  allowSample = false;
  const deniedRoom = (await inspect()).rooms.find((r) => r.id === blueprint.id)!;
  expect(deniedRoom.status).toBe("work_sample_unverified");
  expect(deniedRoom.qualified).toEqual([]);
  expect(deniedRoom.stages.every(s => s.qualification_samples.length === 0)).toBe(true);
  allowSample = true;
  published.definition_hash = hash("changed blueprint");
  native.room_id = "room_differs_from_canonical_native_directory";
  report = await inspect();
  expect(report.rooms.find((r) => r.id === blueprint.id)?.qualified).toEqual(
    [],
  );
  expect(
    report.directions.find((d) => d.from === blueprint.id && d.to === latch.id)
      ?.recipient_status,
  ).toBe("no_available_offer");
});


it("bounds advancing directory pages across the census without inferring absence", async () => {
  let reads = 0;
  const report = await assessBullRoomCoverage(atlas, {
    discover: async () => ({ offers: [], next_cursor: String(++reads).padStart(4, "0") }),
    acceptedQualification: async () => { throw Error("no candidate"); },
  }, { maxPages: 2 });
  expect(reads).toBe(2);
  expect(report.census).toMatchObject({ complete: false, used: { maxPages: 2 } });
  expect(report.rooms.every((r) => r.status === "census_incomplete")).toBe(true);
  expect(report.directions.every((d) => d.recipient_status === "census_incomplete")).toBe(true);
});

it("bounds offer and sample work and preserves explicit owner withdrawal", async () => {
  const blueprint = { ...atlas.rooms[0], exchanges: [] };
  const catalogue = { version: 1, rooms: [blueprint], native_targets: [] };
  await enroll();
  const listed = (await registry.list("engineering")).offers[0];
  let samples = 0;
  const reader: BullCoverageReader = {
    bindings: async () => ["engineering"],
    // Distinct candidates consume separate sample work; repeated pages of
    // one exact candidate are deduplicated before sample admission.
    page: async () => ({ offers: [listed,
      { ...listed, card: { ...listed.card, service_id: listed.card.service_id + ".second" } },
    ], next_cursor: null }),
    acceptedQualification: async () => { samples++; return null; },
  };
  const cappedOffers = await assessBullRoomCoverage(catalogue, reader, { maxOffers: 1 });
  expect(samples).toBe(1);
  expect(cappedOffers.rooms[0].status).toBe("census_incomplete");
  expect(cappedOffers.census).toMatchObject({ complete: false, used: { maxOffers: 1, maxSamples: 1 } });
  samples = 0;
  const cappedSamples = await assessBullRoomCoverage(catalogue, reader, { maxSamples: 1 });
  expect(samples).toBe(1);
  expect(cappedSamples.rooms[0].status).toBe("census_incomplete");
  const withheld = await assessBullRoomCoverage(catalogue, {
    ...reader,
    operatorWithheld: async () => true,
  }, { maxBindings: 0 });
  expect(withheld.rooms[0]).toMatchObject({ status: "operator_withheld", qualified: [] });
  expect(withheld.census?.complete).toBe(false);
  const cappedBindings = await assessBullRoomCoverage(catalogue, reader, { maxBindingReads: 0 });
  expect(cappedBindings.rooms[0].status).toBe("census_incomplete");
  await expect(assessBullRoomCoverage(catalogue, reader, { maxPages: -1 })).rejects.toThrow("budget");
});

it("does not charge duplicate room bindings against the binding budget", async () => {
  const blueprint = { ...atlas.rooms[0], exchanges: [] };
  const catalogue = { version: 1, rooms: [blueprint], native_targets: [] };
  const scanned: string[] = [];
  const reader: BullCoverageReader = {
    bindings: async () => ["engineering", "engineering", "other"],
    page: async (room_id) => {
      scanned.push(room_id);
      return { offers: [], next_cursor: null };
    },
    acceptedQualification: async () => { throw Error("no candidate"); },
  };
  const report = await assessBullRoomCoverage(catalogue, reader, { maxBindings: 2 });
  expect(scanned).toEqual(["engineering", "other"]);
  expect(report.rooms[0].status).toBe("no_available_offer");
  expect(report.census).toMatchObject({ complete: true, used: { maxBindings: 2 } });
});

it("distinguishes full and unknown hosted capacity and permits exact budget completion", async () => {
  const blueprint = { ...atlas.rooms[0], exchanges: [] };
  const catalogue = { version: 1, rooms: [blueprint], native_targets: [] };
  await enroll();
  const listed = (await registry.list("engineering")).offers[0];
  const installed = {
    ...listed,
    card: { ...listed.card, room_id: blueprint.id },
    target_template_id: blueprint.id,
    room_id: "installed",
    room_source: "materialized_blueprint" as const,
    definition_hash: blueprint.definition_hash,
    enrollment_revision: listed.service_revision,
  };
  let slots: number | null = 0;
  const reader = {
    discover: async () => ({ offers: [{ ...installed, available_slots: slots }], next_cursor: null }),
    acceptedQualification: async () => { throw Error("unavailable provider sampled"); },
  };
  const limits = { maxPages: 1, maxOffers: 1, maxSamples: 0 };
  const full = await assessBullRoomCoverage(catalogue, reader, limits);
  expect(full.rooms[0].status).toBe("no_available_offer");
  expect(full.census?.complete).toBe(true);
  slots = null;
  const unknown = await assessBullRoomCoverage(catalogue, reader, limits);
  expect(unknown.rooms[0].status).toBe("census_incomplete");
  expect(unknown.census?.complete).toBe(false);
});

it("returns 404 before parsing body for an unknown bull-service-hires action", async () => {
  const req = new Request(
    "https://spawn.test/api/v1/external-work/conversations/bull-service-hires/hire-1/unknown",
    { method: "POST" },
  );
  await expect(
    routeAgentConversations(req, {
      enabled: true,
      store: conversations,
      authorize: async () => installation,
      installation: async (p) => ({ ...p, bot_name: "Buyer" }),
      directory: async () => [],
      participant: async () => source!.participant,
      bullServices: {
        registry,
        owner: async () => operator,
        buyer: async () => requester,
        read: (id) => journal.read(id),
        reserve: (terms, approvals) => journal.reserve(terms, approvals),
      },
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
});

it("re-reads a retained pre-#1153 card whose name is blank-only text", async () => {
  // A card published before #1153 can carry a blank-only name the prior
   // writer accepted; the retained re-read must keep the exact text.
   source!.provider.card.name = "\u2800";
  const view = await enroll();
  expect(view.enrolled).toBe(true);
  expect(view.provider.card.name).toBe("\u2800");
  const owner = registry.ownerView(operator, "engineering", "service.review");
  expect(owner.provider?.card.name).toBe("\u2800");
  const listed = (await registry.list("engineering")).offers;
  expect(listed).toHaveLength(1);
  expect(listed[0].card.name).toBe("\u2800");
  expect((await select()).status).toBe("awaiting_connection");
});

it("reports an object-shaped wrong-schema stored hire as BULL_HIRE_CORRUPT", async () => {
  await enroll();
  const hire = await select();
  const stored = sql.db
    .prepare("SELECT body FROM bull_service_hires WHERE id=?")
    .get(hire.hire_id) as { body: string };
  const valid = JSON.parse(stored.body);
  // decode() only refused non-object JSON, so an object with the wrong
  // schema was cast to Hire: {} read as BULL_HIRE_NOT_FOUND while its
  // unique selection slot stayed occupied, and a truthy non-string
  // conversation_id wedged resume() in in_conversation forever.
  const bodies = [
    "{}",
    JSON.stringify({ ...valid, conversation_id: 123 }),
    JSON.stringify({ ...valid, cancelled: "yes" }),
    '{"buyer_owner":"other",' + stored.body.slice(1),
  ];
  for (const body of bodies) {
    sql.db
      .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
      .run(body, hire.hire_id);
    expect(() => registry.read(requester, hire.hire_id)).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
    expect(() =>
      registry.select(requester, {
        origin_room_id: "origin",
        work_order_id: "order1",
        room_id: "engineering",
        service_id: "service.review",
        service_revision: hire.service_revision,
      }),
    ).toThrow(
      expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
    );
  }
});
