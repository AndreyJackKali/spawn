import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";
import { hash } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { BullFundedOrderStore, prepareBullFundedOrder, type BullOrder } from "../src/external-work/bull-funded-order";
import { BullServiceRegistry, type BullBuyer, type BullProviderSource } from "../src/external-work/bull-services";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { MonidProviderService, type MonidDelivered, type MonidProviderPorts } from "../src/external-work/monid-provider";
import { routeMonidDecisions, routeMonidProvider, type MonidProviderHttpPorts } from "../src/external-work/monid-provider-http";
import { TestSql } from "./sql";

const START = 1_800_000_000_000, KEY = "k".repeat(32), PRICE = "25000000";
const wallet = (value: string) => "0x" + value.repeat(40);
const seller = { owner_id: "seller-owner", project_id: "seller-project", installation_id: "seller" };
const buyer: BullBuyer = { owner_id: "buyer-owner", project_id: "buyer-project" };
const agent: ExternalPrincipal = {
  ...buyer, installation_id: "buyer", grant_id: "grant", grant_epoch: 1, bot_id: "bot", room_ids: ["origin"], job_ids: [],
  scopes: ["conversations:read", "conversations:write", "commissions:request"], expires_at_ms: START + 9e9,
};
const work = { deliverable: "One signed review", criteria: ["It names every finding"] };
const brief = { brief: "Review the exact capture.", references: ["https://example.com/capture.json"] };

let now: number, sql: TestSql, source: BullProviderSource | null, registry: BullServiceRegistry, journal: BullFundedOrderStore;
let conversations: AgentConversationStore, service: MonidProviderService, http: MonidProviderHttpPorts;
let room: boolean, later: Partial<BullOrder>, given: MonidDelivered | null, asked: any[], question: boolean, person: BullBuyer, owner: BullBuyer;
let ports: MonidProviderPorts, workDigest: string | null;

const tx = <T>(fn: () => T) => sql.transaction(fn);
function open() {
  registry = new BullServiceRegistry(sql, tx, (r, s) => source && source.provider.card.room_id === r && source.provider.card.service_id === s ? source : null,
    (_who, origin, order) => room && origin === "origin" && [...sql.exec<{ id: string }>("SELECT id FROM work WHERE id=?", order)].length === 1
      ? { deliverable_digest: hash(work.deliverable), criteria_digest: hash(work.criteria) } : null, () => now);
  conversations = new AgentConversationStore(sql, tx, () => now);
  journal = new BullFundedOrderStore(sql, tx, () => now);
  ports = {
    registry,
    order: (id) => { const order = journal.read(id); return order && { ...order, ...later }; },
    workOrder: (_who, request) => {
      asked.push(request);
      if (!room || request.origin_room_id !== "origin") return null;
      const work_order_id = "work_" + request.commission_id;
      sql.exec("INSERT OR IGNORE INTO work VALUES(?)", work_order_id);
      return { work_order_id, input_digest: workDigest ?? request.input_digest };
    },
    delivered: () => given, needsAnswer: () => question,
    approvalUrl: (id) => "https://spawnbackrooms.com/monid/" + id,
  };
  service = new MonidProviderService(sql, tx, ports, { waitingPerService: 3, decisionMs: 86_400_000 }, () => now);
  http = { service, monid: async (request) => request.headers.get("x-api-key") === "monid", owner: async () => owner, person: async () => person };
}
beforeEach(() => {
  now = START; room = true; later = {}; given = null; asked = []; question = false; person = buyer; owner = seller; workDigest = null;
  sql = new TestSql();
  sql.exec("CREATE TABLE work(id TEXT PRIMARY KEY)");
  source = {
    provider: {
      ...seller, grant_id: "seller-grant", grant_epoch: 1, publication_hash: hash("published"),
      card: {
        schema_version: "room_service.v1", service_id: "service.review", room_id: "engineering", version: 1, name: "Engineering review",
        description: "One accepted compatibility report", contact_public_agent_id: "public-engineer", offer_id: "offer", offer_version: 1,
        agent_version: 1, capability: "review", input_schema: "brief_v1", output_schemas: ["report_v1"], max_request_bytes: 1024,
        max_run_micro_usd: "1000", cancellation_terms_hash: hash("cancellation"), availability: "available", unavailable_reason: null,
      },
      payee: wallet("2"), arbiter: wallet("3"), chain: "base", currency: "USDC", price_micro_usdc: PRICE, turnaround_ms: 3_600_000,
      reviewer_id: "reviewer-public", qualification_evidence_hash: hash("evidence"),
    },
    participant: { installation_id: "seller", bot_name: "Engineer", active: true, can_read: true, can_write: true },
    available_slots: 1, grant_expires_at_ms: START + 9e9,
  };
  open();
});

const post = (path: string, body: unknown, key = "monid") => new Request("https://spawn.test" + path, {
  method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
async function monid(path: string, body: unknown, key?: string) {
  const reply = await routeMonidProvider(post(path, body, key), path, http), json = await reply.json() as any;
  return { status: reply.status, data: json.data, code: json.error?.code };
}
async function decide(path: string, body?: unknown) {
  const reply = await routeMonidDecisions(body === undefined ? new Request("https://spawn.test" + path) : post(path, body), path, http), json = await reply.json() as any;
  return { status: reply.status, data: json.data, code: json.error?.code };
}
const enroll = () => {
  const view = registry.ownerView(seller, "engineering", "service.review");
  registry.setEnrollment(seller, "engineering", "service.review", { enabled: true, expected_generation: view.generation, provider_digest: view.provider_digest! });
};
const LISTING = "/monid-listings/engineering/service.review";
async function list() {
  enroll();
  const { generation, service_revision } = (await decide(LISTING)).data;
  const made = await decide(LISTING, { listed: true, expected_generation: generation, service_revision });
  expect(made.data).toMatchObject({ listed: true, service_revision });
  return service_revision as string;
}
const request = (service_revision: string, over: object = {}) =>
  ({ room_id: "engineering", service_id: "service.review", service_revision, price_micro_usdc: PRICE, input: brief, request_key: KEY, ...over });
async function ask(over: object = {}) {
  const made = await monid("/commissions", request(await list(), over));
  expect(made.status).toBe(200);
  return made.data.commission_id as string;
}
const status = async (id: string, key = KEY) => (await monid(`/commissions/${id}/status`, { request_key: key })).data;
async function approve(id: string, over: object = {}) {
  const { quote_digest } = (await decide(`/monid-approvals/${id}/request`)).data;
  return decide(`/monid-approvals/${id}/approve`, { quote_digest, origin_room_id: "origin", share_result: true, ...over });
}
const hireOf = (id: string) => JSON.parse([...sql.exec<{ body: string }>("SELECT body FROM monid_commissions WHERE id=?", id)][0]!.body).hire_id as string;
/** The existing conversation, agreement and order code, up to the point where a wallet would sign. */
function pay(id: string) {
  const hire = registry.resume(agent, "Buyer", hireOf(id), conversations), me = { ...agent, bot_name: "Buyer" };
  const talk = conversations.read(me, hire.conversation_id!), ids = { conversation_id: talk.conversation_id, transcript_hash: talk.transcript_hash };
  conversations.agree(me, ids);
  conversations.agree({ ...seller, room_ids: [], bot_name: "Engineer" } as never, ids);
  const { draft } = conversations.draft(me, { ...ids, idempotency_key: "draft-" + id, proposal: {
    title: "Review", summary: "Review it", deliverable: work.deliverable, acceptance_criteria: work.criteria, proposed_micro_usdc: PRICE } });
  const terms = prepareBullFundedOrder(conversations.read(me, ids.conversation_id), {
    ...ids, draft_id: draft!.draft_id, chain: "base", payer: wallet("1"), payee: wallet("2"), arbiter: wallet("3"), expiry_hours: 1, allow_bull_quote: true,
    service_revision: hire.service_revision, expires_at_seconds: START / 1000 + 3600, max_protocol_fee_wei: "1000", max_gas_cost_wei: "2000" } as never);
  const approval = (role: "buyer" | "seller") => ({ role, owner_id: role + "-owner", installation_id: role,
    wallet: role === "buyer" ? terms.payer : terms.payee, order_digest: hash(terms), receipt_id: role + "-approval" });
  const approvals = { buyer: approval("buyer"), seller: approval("seller") };
  return registry.reserve(hire.hire_id, agent, terms, approvals, (key) => journal.read(key), () => journal.reserve(terms, approvals));
}
const delivery = { revision: 1, artifact_hash: hash("report"), receipt_id: "delivery-1" };
const review = (order: BullOrder, decision: "accept" | "reject") =>
  ({ delivery, order_digest: order.order_digest, arbiter: wallet("3"), owner_id: "reviewer", decision, receipt_id: "review-1" });
const files = (): MonidDelivered => ({ artifact_hash: hash("report"), attribution: ["Engineering room"], files: [{ name: "report.pdf", content_type: "application/pdf",
  size_bytes: 9, content_hash: hash("file"), url: "https://files.example.com/report.pdf", url_expires_at_ms: now + 60_000 }] });

it("shows a service only after its owner lists that exact published revision here", async () => {
  const none = { services: [], next_after: null };
  expect((await monid("/services", {})).data).toEqual(none);
  enroll();
  expect((await monid("/services", {})).data, "enrolling in SPAWN is not listing on Monid").toEqual(none);
  const { generation, service_revision } = (await decide(LISTING)).data, change = { listed: true, expected_generation: generation, service_revision };
  owner = { owner_id: "other", project_id: "other" };
  expect((await decide(LISTING, change)).code).toBe("BULL_SERVICE_OWNER_REQUIRED");
  expect((await decide(LISTING)).code).toBe("BULL_SERVICE_OWNER_REQUIRED");
  owner = seller;
  expect((await decide(LISTING, { ...change, service_revision: hash("older") })).code).toBe("BULL_SERVICE_CHANGED");
  expect((await decide(LISTING, { ...change, expected_generation: 4 })).code).toBe("MONID_LISTING_CHANGED");
  const made = await decide(LISTING, change);
  expect(await decide(LISTING, change), "the same change again").toEqual(made);
  const seen = (await monid("/services", {})).data;
  expect(seen.services).toEqual([{ room_id: "engineering", service_id: "service.review", service_revision, name: "Engineering review",
    description: "One accepted compatibility report", capability: "review", delivers: ["report_v1"], max_request_bytes: 1024, turnaround_ms: 3_600_000,
    price_micro_usdc: PRICE, currency: "USDC", paid_in: "SPAWN", includes_tool_costs: true, cancellation_terms_hash: hash("cancellation") }]);
  for (const secret of ["seller-owner", "seller-project", "seller-grant", wallet("2"), wallet("3"), "public-engineer", "max_run"])
    expect(JSON.stringify(seen)).not.toContain(secret);

  source!.available_slots = 0;
  expect((await monid("/services", {})).data).toEqual(none);
  source!.available_slots = 1; source!.provider.price_micro_usdc = "9";
  expect((await monid("/services", {})).data, "a changed offer").toEqual(none);
  enroll();
  expect((await monid("/services", {})).data, "the owner enrolled the new offer, but has not listed it").toEqual(none);
  source = null;
  expect((await monid("/services", {})).data, "a room that went private").toEqual(none);
  expect((await decide(LISTING)).data).toMatchObject({ listed: false, service_revision: null });
  expect((await decide(LISTING, { listed: false, expected_generation: 1 })).data).toMatchObject({ generation: 2, listed: false });
});

it("pages through listings past ones that are no longer published", async () => {
  await list();
  for (let i = 1; i <= 25; i++) sql.exec("INSERT INTO monid_service_listings VALUES('a',?,1,?,'o','p')", "s" + i, hash("gone"));
  expect((await monid("/services", {})).data).toMatchObject({ services: [{ room_id: "engineering" }], next_after: null });
  expect((await monid("/services", { after: "engineering/service.review" })).data.services).toEqual([]);
  expect((await monid("/services", { after: "no-slash" })).code).toBe("INVALID_EXTERNAL_REQUEST");
});

it("only asks: nothing is hired, reserved or paid until the buyer decides in SPAWN", async () => {
  const id = await ask(), seen = await status(id);
  expect(seen).toMatchObject({ status: "awaiting_approval", final: false, reviewed_and_accepted: false, price_micro_usdc: PRICE,
    approval_url: "https://spawnbackrooms.com/monid/" + id, approval_expires_at_ms: START + 86_400_000 });
  expect(asked).toEqual([]);
  expect([...sql.exec("SELECT * FROM bull_service_hires")]).toEqual([]);
  expect((await monid(`/commissions/${id}/result`, { request_key: KEY })).code).toBe("RESULT_NOT_ACCEPTED");
  expect(JSON.stringify([...sql.exec("SELECT * FROM monid_commissions")])).not.toContain(KEY);
});

it("refuses a request that differs from the published service", async () => {
  const revision = await list(), send = async (over: object) => (await monid("/commissions", request(revision, over))).code;
  expect(await send({ price_micro_usdc: "1" })).toBe("PRICE_CHANGED");
  expect(await send({ service_revision: hash("older") })).toBe("BULL_SERVICE_CHANGED");
  expect(await send({ service_id: "service.other" })).toBe("SERVICE_NOT_LISTED");
  expect(await send({ request_key: "short" })).toBe("INVALID_EXTERNAL_REQUEST");
  expect(await send({ buyer: buyer.owner_id })).toBe("INVALID_EXTERNAL_REQUEST");
  expect(await send({ input: { brief: "\u200b" } })).toBe("INVALID_EXTERNAL_REQUEST");
  for (const url of ["http://example.com/a", "https://me:secret@example.com/", "https://example.com/#a", "nothing"])
    expect(await send({ input: { brief: "Look.", references: [url] } })).toBe("INVALID_EXTERNAL_REQUEST");
  expect(await send({ input: { brief: "x".repeat(1100) } })).toBe("REQUEST_TOO_LARGE");
  expect(await send({ input: { brief: "Use api_key=abcdefgh12345678 please" } })).toBe("SECRET_IN_REQUEST");
  source!.available_slots = 0;
  expect(await send({})).toBe("BULL_PROVIDER_AT_CAPACITY");
  expect([...sql.exec("SELECT * FROM monid_commissions")]).toEqual([]);
});

it("finds one original for repeats, also after a restart and after the service left", async () => {
  const revision = await list(), first = await monid("/commissions", request(revision));
  expect(await monid("/commissions", request(revision))).toEqual(first);
  for (const over of [{ input: { ...brief, brief: "Something else." } }, { price_micro_usdc: "1" }, { room_id: "elsewhere" }, { service_id: "elsewhere" }, { service_revision: hash("x") }])
    expect((await monid("/commissions", request(revision, over))).code).toBe("REQUEST_KEY_REUSED");
  const id = first.data.commission_id;
  await approve(id); await approve(id);
  open();
  const approved = await monid("/commissions", request(revision));
  expect(approved.data).toMatchObject({ commission_id: id, status: "awaiting_payment" });
  expect([...sql.exec("SELECT id FROM bull_service_hires")].length).toBe(1);
  pay(id);
  source = null;
  expect((await monid("/commissions", request(revision))).data).toMatchObject({ commission_id: id, status: "payment_pending" });
  expect([...sql.exec("SELECT id FROM monid_commissions")].length).toBe(1);
});

it("limits undecided requests, and lets an unanswered one end", async () => {
  const revision = await list(), at = (n: number) => monid("/commissions", request(revision, { request_key: String(n).repeat(32) }));
  const id = (await at(1)).data.commission_id;
  await at(2); await at(3);
  expect(await at(4)).toMatchObject({ status: 429, code: "TOO_MANY_WAITING" });
  now += 86_400_000;
  expect(await status(id, "1".repeat(32))).toMatchObject({ status: "expired", final: true, approval_url: null });
  expect((await approve(id)).code).toBe("REQUEST_NOT_WAITING");
  expect((await decide(`/monid-approvals/${id}/decline`, {})).code).toBe("REQUEST_NOT_WAITING");
  expect((await monid(`/commissions/${id}/cancel`, { request_key: "1".repeat(32) })).data.status).toBe("expired");
  expect((await at(4)).status).toBe(200);
});

it("counts requests that were taken back or declined, and keeps no brief of them", async () => {
  const revision = await list(), at = (n: number) => monid("/commissions", request(revision, { request_key: String(n).repeat(32) })), ids: string[] = [];
  const bodies = () => [...sql.exec<{ id: string; body: string }>("SELECT id,body FROM monid_commissions")].map((item) => [item.id, JSON.parse(item.body).input !== null || item.body.includes(brief.brief)]);
  for (const n of [1, 2]) {
    ids.push((await at(n)).data.commission_id);
    await monid(`/commissions/${ids.at(-1)}/cancel`, { request_key: String(n).repeat(32) });
  }
  ids.push((await at(3)).data.commission_id);
  await monid(`/commissions/${ids[2]}/cancel`, { request_key: "3".repeat(32) });
  expect(await at(4)).toMatchObject({ status: 429, code: "TOO_MANY_WAITING" });
  expect(bodies()).toEqual(ids.map((id) => [id, false]));
  expect((await at(1)).data, "the digest still finds the same request").toMatchObject({ commission_id: ids[0], status: "cancelled" });
  expect((await decide(`/monid-approvals/${ids[0]}/request`)).data).toMatchObject({ status: "cancelled", input: null });

  now += 86_400_000;
  const next = (await at(4)).data.commission_id;
  await decide(`/monid-approvals/${next}/decline`, {});
  await at(5); await at(6);
  expect((await at(7)).code, "a declined one counts too").toBe("TOO_MANY_WAITING");
  expect(bodies().find(([id]) => id === next)).toEqual([next, false]);
});

it("deletes the brief of a request that ran out unanswered, with or without another request", async () => {
  const id = await ask(), kept = () => JSON.parse([...sql.exec<{ body: string }>("SELECT body FROM monid_commissions WHERE id=?", id)][0]!.body).input;
  expect(service.nextWakeMs()).toBe(START + 86_400_000);
  now += 86_399_999;
  service.tick();
  expect(kept()).toEqual(brief);
  now += 1;
  service.tick();
  expect([kept(), service.nextWakeMs()]).toEqual([null, null]);
  expect(await status(id)).toMatchObject({ status: "expired", final: true });
  expect((await approve(id)).code).toBe("REQUEST_NOT_WAITING");

  const revision = (await decide(LISTING)).data.service_revision, make = async (key: string) => (await monid("/commissions", request(revision, { request_key: key }))).data.commission_id;
  const stored = (which: string) => JSON.parse([...sql.exec<{ body: string }>("SELECT body FROM monid_commissions WHERE id=?", which)][0]!.body).input;
  const second = await make("s".repeat(32));
  now += 86_400_000;
  const third = await make("t".repeat(32));
  expect([stored(second), stored(third)]).toEqual([null, brief]);
  now += 86_400_000;
  expect((await decide(`/monid-approvals/${third}/request`)).data).toMatchObject({ status: "expired", input: null });
  const bought = await make("u".repeat(32));
  await approve(bought);
  now += 86_400_000;
  service.tick();
  expect([stored(bought), (await status(bought, "u".repeat(32))).status], "an approved request keeps its brief").toEqual([brief, "awaiting_payment"]);
});

it("keeps taking requests and deleting briefs beside a damaged record", async () => {
  const damaged = await ask(), revision = (await decide(LISTING)).data.service_revision;
  sql.exec("UPDATE monid_commissions SET body='{' WHERE id=?", damaged);
  expect(service.nextWakeMs(), "it never wakes the host").toBe(null);
  const key = "r".repeat(32), id = (await monid("/commissions", request(revision, { request_key: key }))).data.commission_id;
  now += 86_400_000;
  service.tick();
  expect([(await status(id, key)).status, service.nextWakeMs()]).toEqual(["expired", null]);
  expect((await monid("/commissions", request(revision, { request_key: "n".repeat(32) }))).status).toBe(200);
  expect((await monid(`/commissions/${damaged}/status`, { request_key: KEY })).code).toBe("MONID_COMMISSION_CORRUPT");
});

it("lets only the holder of the key read, and tells others nothing", async () => {
  const id = await ask();
  for (const [path, key] of [[id, "z".repeat(32)], ["monid_ask_unknown", KEY], [id, ""], [id, "monid"]] as const)
    for (const action of ["status", "result", "cancel"])
      expect(await monid(`/commissions/${path}/${action}`, { request_key: key })).toMatchObject({ status: 404, code: "COMMISSION_NOT_FOUND" });
  expect(await monid(`/commissions/${id}/status`, { request_key: KEY }, "wrong")).toMatchObject({ status: 401, code: "MONID_CREDENTIAL_REQUIRED" });
  expect((await monid("/services", {}, "wrong")).status).toBe(401);
  for (const path of ["/listings", "/commissions/" + id, `/commissions/${id}/approve`, `/commissions/${id}/status/more`, "/services/more"])
    expect((await monid(path, { request_key: KEY })).code).toBe("NOT_FOUND");
  const get = await routeMonidProvider(new Request("https://spawn.test/services", { headers: { "x-api-key": "monid" } }), "/services", http);
  expect(get.status).toBe(404);
  const query = await routeMonidProvider(new Request("https://spawn.test/services?key=a", { headers: { "x-api-key": "monid" } }), "/services", http);
  expect(query.status).toBe(422);
});

it("binds the buyer's approval to the exact request, quote and their own room", async () => {
  const id = await ask(), page = (await decide(`/monid-approvals/${id}/request`)).data;
  expect(page).toMatchObject({ input: brief, price_micro_usdc: PRICE, turnaround_ms: 3_600_000, cancellation_terms_hash: hash("cancellation") });
  expect((await approve(id, { quote_digest: hash("other") })).code).toBe("QUOTE_CHANGED");
  expect((await approve(id, { origin_room_id: "someone-elses" })).code).toBe("BULL_HIRE_ORIGIN_DENIED");
  workDigest = hash("another request");
  expect((await approve(id)).code).toBe("REQUEST_CHANGED");
  workDigest = null; person = { owner_id: "seller-owner", project_id: "p" };
  expect((await approve(id)).code).toBe("SELF_COMMISSION_NOT_ALLOWED");
  person = buyer;
  expect((await status(id)).status, "every refusal left it undecided").toBe("awaiting_approval");
  expect((await approve(id)).data).toMatchObject({ status: "awaiting_payment", approval_url: null });
  expect(asked.at(-1)).toMatchObject({ commission_id: id, origin_room_id: "origin", ...brief, input_digest: page.input_digest });
  expect((await approve(id, { origin_room_id: "other" })).code).toBe("ALREADY_APPROVED");
  person = { owner_id: "stranger", project_id: "stranger" };
  expect((await decide(`/monid-approvals/${id}/request`)).code).toBe("COMMISSION_NOT_FOUND");
  expect((await decide(`/monid-approvals/${id}/approve`, { quote_digest: page.quote_digest, origin_room_id: "origin", share_result: true })).code).toBe("COMMISSION_NOT_FOUND");
});

it("refuses approval once the owner changed or unlisted the service", async () => {
  const id = await ask();
  await decide(LISTING, { listed: false, expected_generation: 1 });
  expect((await approve(id)).code).toBe("BULL_SERVICE_CHANGED");
  await list();
  expect((await approve(id)).code, "enrolled again, so it is another revision").toBe("BULL_SERVICE_CHANGED");
  expect((await decide(`/monid-approvals/${id}/decline`, {})).data).toMatchObject({ status: "declined", final: true });
  expect((await decide(`/monid-approvals/${id}/decline`, {})).data.status).toBe("declined");
  expect((await approve(id)).code).toBe("REQUEST_NOT_WAITING");
});

it("reports an outdated quote, with no link, once the offer is no longer the one asked for", async () => {
  const change: Record<string, () => unknown> = {
    repriced: async () => { source!.provider.price_micro_usdc = "26000000"; await list(); },
    unlisted: async () => decide(LISTING, { listed: false, expected_generation: (await decide(LISTING)).data.generation }),
    withdrawn: () => { source = null; },
  };
  const end: Record<string, (id: string, key: string) => Promise<unknown>> = {
    cancelled: (id, key) => monid(`/commissions/${id}/cancel`, { request_key: key }),
    declined: (id) => decide(`/monid-approvals/${id}/decline`, {}),
    expired: async () => { now += 86_400_000; },
  };
  const whole = source!;
  let n = 0;
  for (const [how, apply] of Object.entries(change)) for (const [last, finish] of Object.entries(end)) {
    source = whole; source.provider.price_micro_usdc = PRICE;
    sql.exec("DELETE FROM monid_commissions");
    const key = String(++n).repeat(32), id = await ask({ request_key: key }), label = `${how}, then ${last}`;
    expect(await status(id, key), label).toMatchObject({ status: "awaiting_approval" });
    await apply();
    expect(await status(id, key), label).toMatchObject({ status: "quote_outdated", final: false, approval_url: null, approval_expires_at_ms: null });
    expect((await decide(`/monid-approvals/${id}/request`)).data, label).toMatchObject({ status: "quote_outdated", approval_url: null });
    expect((await approve(id)).code, label).toBe("BULL_SERVICE_CHANGED");
    await finish(id, key);
    expect(await status(id, key), label).toMatchObject({ status: last, final: true });
  }
  expect([...sql.exec("SELECT * FROM bull_service_hires")]).toEqual([]);
});

it("lets the caller cancel before the decision, and only the buyer afterwards", async () => {
  const id = await ask(), cancel = () => monid(`/commissions/${id}/cancel`, { request_key: KEY });
  expect((await cancel()).data).toMatchObject({ status: "cancelled", final: true });
  expect((await cancel()).data.status).toBe("cancelled");
  expect((await approve(id)).code).toBe("REQUEST_NOT_WAITING");
  const revision = (await decide(LISTING)).data.service_revision, key = "b".repeat(32);
  const next = (await monid("/commissions", request(revision, { request_key: key }))).data.commission_id;
  await approve(next);
  expect((await monid(`/commissions/${next}/cancel`, { request_key: key })).code).toBe("CANCEL_IN_SPAWN");
  registry.cancel(buyer, hireOf(next));
  expect(await status(next, key)).toMatchObject({ status: "cancelled", final: true });
});

it("reads every step from SPAWN's order, and calls only an accepted delivery accepted", async () => {
  const id = await ask();
  await approve(id);
  question = true;
  expect(await status(id)).toMatchObject({ status: "awaiting_payment", needs_answer_in_spawn: true });
  const order = pay(id), at = async (change: Partial<BullOrder>) => { later = change; const { status: s, final, reviewed_and_accepted } = await status(id); return [s, final, reviewed_and_accepted]; };
  const intent = (kind: "release" | "refund") => ({ kind, transaction_hash: "0x", review_receipt_id: null });
  expect(await at({})).toEqual(["payment_pending", false, false]);
  expect(await at({ status: "funding_submitted" })).toEqual(["payment_pending", false, false]);
  expect(await at({ status: "funded" })).toEqual(["in_progress", false, false]);
  expect(await at({ status: "funded_expired" })).toEqual(["refund_due", false, false]);
  expect(await at({ status: "delivered", delivery })).toEqual(["delivered_unreviewed", false, false]);
  expect(await at({ status: "released_unreviewed", delivery })).toEqual(["paid_unreviewed", true, false]);
  expect(await at({ status: "released", delivery })).toEqual(["paid_unreviewed", true, false]);
  expect(await at({ status: "reviewed", delivery, review: review(order, "reject") })).toEqual(["rejected", false, false]);
  expect(await at({ status: "settlement_intent", delivery, review: review(order, "reject"), settlement_intent: intent("refund") })).toEqual(["refund_due", false, false]);
  expect(await at({ status: "refunded", delivery, review: review(order, "reject") })).toEqual(["refunded", true, false]);
  for (const change of [{ delivery: { ...delivery, revision: 2 } }, { review: { ...review(order, "accept"), order_digest: hash("other") } }])
    expect((await at({ status: "reviewed", delivery, review: review(order, "accept"), ...change }))[2], "a review of something else").toBe(false);
  expect(await at({ status: "settlement_intent", delivery, review: review(order, "accept"), settlement_intent: intent("release") })).toEqual(["accepted", true, true]);
  expect(await at({ status: "released", delivery, review: review(order, "accept") })).toEqual(["accepted", true, true]);

  // Money that moved from outside SPAWN: nothing was planned here, and only the chain shows it.
  const shown = (kind: "release" | "refund", review_chronology: "prior" | "unproven" | "refund") => ({ status: "settlement_intent", settlement_intent: null,
    observed_settlement: { receipt: { kind }, review_chronology }, deferred_credit: { type: "credit", receipt: { kind } } }) as unknown as Partial<BullOrder>;
  const accepted = { delivery, review: review(order, "accept") };
  given = files();
  for (const [label, change] of Object.entries({ nothing: {}, delivered: { delivery }, rejected: { delivery, review: review(order, "reject") }, accepted }))
    for (const from of [shown("refund", "refund"), { ...shown("refund", "refund"), deferred_credit: null }, { ...shown("refund", "refund"), observed_settlement: null }, { ...shown("refund", "refund"), settlement_intent: intent("release") }]) {
      expect(await at({ ...from, ...change }), label).toEqual(["refund_due", false, false]);
      expect((await monid(`/commissions/${id}/result`, { request_key: KEY })).code, label).toBe("RESULT_NOT_ACCEPTED");
    }
  for (const change of [{}, { delivery }, { delivery, review: review(order, "reject") }])
    for (const from of [shown("release", "unproven"), { ...shown("release", "unproven"), observed_settlement: null }])
      expect(await at({ ...from, ...change })).toEqual(["paid_unreviewed", true, false]);
  expect(await at({ ...shown("release", "prior"), observed_settlement: null, settlement_intent: intent("release"), ...accepted }), "SPAWN's own release, seen as a credit").toEqual(["accepted", true, true]);
  expect(await at({ ...shown("release", "unproven"), ...accepted }), "paid before the review could be shown").toEqual(["paid_unreviewed", true, false]);
  expect(await at({ ...shown("release", "prior"), ...accepted })).toEqual(["accepted", true, true]);

  later = { terms: { ...order.terms, amount_micro: "1" } };
  expect((await monid(`/commissions/${id}/status`, { request_key: KEY })).code, "an order at another price").toBe("ORDER_UNAVAILABLE");
  later = {}; room = false;
  expect((await monid(`/commissions/${id}/status`, { request_key: KEY })).code, "the buyer lost the room").toBe("BULL_HIRE_ORIGIN_DENIED");
});

it("hands over only the reviewed files, and only if the buyer shares them", async () => {
  const id = await ask(), result = () => monid(`/commissions/${id}/result`, { request_key: KEY });
  await approve(id, { share_result: false });
  const order = pay(id);
  given = files();
  later = { status: "delivered", delivery };
  expect((await result()).code).toBe("RESULT_NOT_ACCEPTED");
  later = { status: "reviewed", delivery, review: review(order, "accept") };
  expect(await result()).toMatchObject({ status: 403, code: "RESULT_KEPT_IN_SPAWN" });
  await approve(id);
  expect((await result()).data).toMatchObject({ status: "accepted", reviewed_and_accepted: true, artifact_hash: hash("report"), files: files().files,
    attribution: ["Engineering room"], acceptance: { delivery_revision: 1, review_receipt_id: "review-1" } });
  given = { ...files(), artifact_hash: hash("an earlier draft") };
  expect((await result()).code).toBe("RESULT_UNAVAILABLE");
  given = null;
  expect((await result()).code).toBe("RESULT_UNAVAILABLE");
  given = files(); now += 60_000;
  expect((await result()).code, "links that ended").toBe("RESULT_UNAVAILABLE");
  given = { ...files(), files: [{ ...files().files[0]!, url: "http://files.example.com/a" }] };
  expect((await result()).code).toBe("RESULT_UNAVAILABLE");
  given = files();
  await approve(id, { share_result: false });
  expect((await result()).code, "the buyer changed their mind").toBe("RESULT_KEPT_IN_SPAWN");
});

it("refuses unknown pages, other body types and a broken clock or record", async () => {
  const id = await ask(), send = async (path: string, init?: RequestInit) => {
    const reply = await routeMonidDecisions(new Request("https://spawn.test" + path, init), path.split("?")[0]!, http);
    return ((await reply.json()) as any).error?.code;
  };
  for (const path of [`/monid-approvals/${id}`, `/monid-approvals/${id}/request/more`, `/monid-approvals/${id}/approve`, `/other/${id}/request`])
    expect(await send(path)).toBe("NOT_FOUND");
  expect(await send(LISTING, { method: "DELETE" })).toBe("NOT_FOUND");
  expect(await send(LISTING + "?a=1")).toBe("INVALID_EXTERNAL_REQUEST");
  const headers = { "x-api-key": "monid", "content-type": "text/plain" };
  const plain = await routeMonidProvider(new Request("https://spawn.test/services", { method: "POST", headers, body: "{}" }), "/services", http);
  expect(plain.status).toBe(415);
  now = NaN;
  expect((await monid(`/commissions/${id}/status`, { request_key: KEY })).code).toBe("CLOCK_UNAVAILABLE");
  now = START;
  await approve(id);
  sql.exec("UPDATE monid_commissions SET body=json_set(body,'$.hire_id',NULL)");
  expect((await monid(`/commissions/${id}/status`, { request_key: KEY })).code).toBe("MONID_COMMISSION_CORRUPT");
  sql.exec("UPDATE monid_commissions SET body='{'");
  expect((await monid(`/commissions/${id}/status`, { request_key: KEY })).code).toBe("MONID_COMMISSION_CORRUPT");
});

it("hides its own faults, and refuses missing limits", async () => {
  http = { ...http, monid: async () => { throw new Error("the secret store said: xyz"); } };
  expect(await monid("/services", {})).toMatchObject({ status: 500, code: "INTERNAL" });
  for (const limits of [{ waitingPerService: 0, decisionMs: 1 }, { waitingPerService: 1, decisionMs: Infinity }])
    expect(() => new MonidProviderService(sql, tx, ports, limits)).toThrow("INVALID_MONID_PROVIDER_LIMITS");
  const id = await ask().catch(() => "");
  expect(id).toBe("");
});

/** The connector in agents/monid-connector replays these answers on Monid's own engine, so the two sides cannot drift apart unnoticed. */
it("matches the recorded answers the connector is tested on", async () => {
  const taken: Record<string, unknown> = {}, id = "monid_ask_00000000000000000000000000000001";
  const keep = async (name: string, description: string, path: string, body: unknown) => {
    const { status: code, data, code: error } = await monid(path, body);
    const plain = JSON.parse(JSON.stringify(data === undefined ? { error: { code: error } } : { data }).replaceAll(real || "\0", id));
    taken[name] = { name, description, calls: [{ req: { method: "POST", url: "{{request.origin}}/api/v1/monid/v1" + path.replace(real || "\0", id) }, res: { status: code, body: plain } }] };
    return data;
  };
  let real = "";
  const revision = await list();
  await keep("services", "One listed SPAWN service.", "/services", {});
  await monid("/commissions", request(revision)).then((made) => { real = made.data.commission_id; });
  await keep("asked", "A request that waits for the buyer. Nothing is bought.", "/commissions", request(revision));
  await keep("price-changed", "The price is not the published one.", "/commissions", request(revision, { price_micro_usdc: "1", request_key: "p".repeat(32) }));
  await keep("not-accepted", "There is no accepted delivery yet.", `/commissions/${real}/result`, { request_key: KEY });
  await approve(real);
  const order = pay(real);
  given = files();
  later = { status: "delivered", delivery };
  await keep("delivered-unreviewed", "Delivered, and not reviewed.", `/commissions/${real}/status`, { request_key: KEY });
  await keep("cancel-in-spawn", "After approval only the buyer can cancel, in SPAWN.", `/commissions/${real}/cancel`, { request_key: KEY });
  later = { status: "released", delivery, review: review(order, "accept") };
  await keep("result", "The accepted files.", `/commissions/${real}/result`, { request_key: KEY });
  const folder = new URL("../../../agents/monid-connector/spawn/fixtures/", import.meta.url);
  for (const [name, value] of Object.entries(taken)) {
    const path = new URL(`synthetic-${name}.json`, folder), text = JSON.stringify(value, null, 4) + "\n";
    if (process.env.SPAWN_WRITE_MONID_FIXTURES === "1") { mkdirSync(folder, { recursive: true }); writeFileSync(path, text); }
    expect(existsSync(path), `${name} is recorded`).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(value);
  }
});
