import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { inspectGeneratedMediaBytes } from "../src/social/media-export";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import {
  BullFundedOrderStore,
  prepareBullFundedOrder,
  type BullApproval,
} from "../src/external-work/bull-funded-order";
import {
  BullPeerCommissions,
  type PeerCommissionRequest,
} from "../src/external-work/bull-peer-commission";
import { TestSql } from "./sql";
import type { ExternalPrincipal } from "../src/external-work/contracts";

const videoFixture = JSON.parse(readFileSync(new URL("./fixtures/bull-synthetic-video.json", import.meta.url), "utf8")) as {
  source: { base64: string; size_bytes: number; sha256: string; duration_seconds: number };
  cut: { base64: string; size_bytes: number; sha256: string; duration_seconds: number };
};
const byteDigest = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
function videoBytes(record: typeof videoFixture.source) {
  const bytes = Uint8Array.from(Buffer.from(record.base64, "base64"));
  expect(bytes.byteLength).toBe(record.size_bytes);
  expect(byteDigest(bytes)).toBe("sha256:" + record.sha256);
  expect(inspectGeneratedMediaBytes(bytes)).toMatchObject({
    mime_type: "video/mp4", duration_seconds: record.duration_seconds, width: 32, height: 32,
  });
  return bytes;
}

function openSql(path: string) {
  const sql = new TestSql();
  sql.db.close();
  sql.db = new DatabaseSync(path);
  return sql;
}

it.each([
  [
    "PORTAGE-79",
    "LATCH-03",
    "Adapter review",
    "Adapter v4 is compatible with the pinned public API.",
    "release",
  ],
  [
    "SPLICE-01",
    "CLIPS-00",
    "Teaser review",
    "Edit notes for take 2, seconds 8 through 12.",
    "release",
  ],
  ["SPLICE-01", "CLIPS-00", "Video cut", "", "release"],
  ["PORTAGE-79", "LATCH-03", "Expired adapter review", "", "refund"],
  ["PORTAGE-79", "LATCH-03", "Premature third-party release", "", "discrepancy"],
])("reconciles %s → %s: %s", async (source, target, title, output, outcome) => {
  const dir = mkdtempSync(join(tmpdir(), "spawn-peer-"));
  let parentSql = openSql(join(dir, "parent.sqlite"));
  let childSql = openSql(join(dir, "provider.sqlite"));
  try {
    const isVideo = title === "Video cut";
    const sourceBytes = isVideo ? videoBytes(videoFixture.source) : new TextEncoder().encode("selected excerpt");
    const resultBytes = isVideo ? videoBytes(videoFixture.cut) : new TextEncoder().encode(output);
    if (isVideo) {
      expect(byteDigest(resultBytes)).not.toBe(byteDigest(sourceBytes));
      writeFileSync(join(dir, "selected-footage.mp4"), sourceBytes);
    }
    const req: PeerCommissionRequest = {
      parent_order_id: "parent-order",
      stage_id: "review-edit",
      stage_revision: 3,
      buyer: {
        project_id: "project-buyer",
        room_id: source,
        installation_id: "buyer",
      },
      provider: {
        project_id: "project-seller",
        room_id: target,
        installation_id: "seller",
      },
      selected_input: {
        artifact_id: "input",
        revision: 2,
        content_hash: byteDigest(sourceBytes),
        export_grant_id: "approved-file",
        export_grant_epoch: 4,
        license_hash: hash(isVideo ? "original synthetic color footage test fixture" : "license"),
        classification: "private",
      },
      ...(target === "CLIPS-00"
        ? {
            selected_input_policy: {
              schema: "bull_peer_selected_input.v1" as const,
              media_type: isVideo ? "video/mp4" as const : "text/plain" as const,
              byte_length: sourceBytes.byteLength,
              max_bytes: isVideo ? 4096 : 64,
            },
          }
        : {}),
      ...(isVideo ? { selected_output_policy: { schema: "bull_peer_selected_output.v1" as const, media_type: "video/mp4" as const, max_bytes: 1024 } } : {}),
      service_revision: hash("service revision"),
      max_micro_usdc: "25000000",
    };
    parentSql.db.exec(
      "CREATE TABLE stage(id TEXT PRIMARY KEY, revision INTEGER, applied INTEGER, artifact BLOB, receipt TEXT); INSERT INTO stage VALUES('review-edit',3,0,NULL,NULL); CREATE TABLE holds(child TEXT PRIMARY KEY, amount TEXT, disposition TEXT)",
    );
    let canRead = true,
      canCommission = true,
      budget = true,
      inputGrant = true;
    function parentStore() {
      return new BullPeerCommissions(
        parentSql,
        (fn) => parentSql.transaction(fn),
        {
          canCommission: () => canCommission,
          reserveBudget: (_, terms) => {
            parentSql.exec(
              "INSERT INTO holds VALUES(?,?,'held')",
              terms.order_id,
              terms.amount_micro,
            );
            return budget;
          },
          canReleaseInput: (_, recipient) =>
            inputGrant && recipient.grant_epoch === 4,
          canReceive: () => canRead,
          canReconcileRefund: () => true,
          canReconcileUnreviewedRelease: () => true,
          applyUnreviewedRelease: (_, result) => parentSql.db.prepare("UPDATE holds SET disposition='paid-without-review' WHERE child=? AND amount=? AND disposition='held'")
            .run(result.child_order_id, result.principal_micro_usdc).changes === 1,
          applyRefund: (_, result) =>
            parentSql.db
              .prepare(
                "UPDATE holds SET disposition='refunded' WHERE child=? AND amount=? AND disposition='held'",
              )
              .run(result.child_order_id, result.principal_micro_usdc)
              .changes === 1,
          apply: (request, returned, bytes) => {
            const info = parentSql.db
              .prepare(
                "UPDATE stage SET applied=applied+1, artifact=?, receipt=? WHERE id=? AND revision=? AND applied=0",
              )
              .run(
                bytes,
                returned.delivery_receipt_id,
                request.stage_id,
                request.stage_revision,
              );
            return (
              info.changes === 1 &&
              parentSql.db
                .prepare(
                  "UPDATE holds SET disposition='paid' WHERE child=? AND disposition='held'",
                )
                .run(returned.child_order_id).changes === 1
            );
          },
        },
        () => now,
      );
    }
    let now = 1800000000000;
    const childStore = () =>
      new BullFundedOrderStore(
        childSql,
        (fn) => childSql.transaction(fn),
        () => now,
      );
    let child = childStore(),
      parent = parentStore();
    const conversation = new AgentConversationStore(
      childSql,
      (fn) => childSql.transaction(fn),
      () => now,
    );
    const buyer = {
      installation_id: "buyer",
      bot_name: source,
      room_ids: [],
    };
    const seller = {
      installation_id: "seller",
      bot_name: target,
      room_ids: [],
    };
    const opened = conversation.open(
      buyer,
      {
        idempotency_key: "open",
        target: { kind: "installation", installation_id: "seller" },
        message: title,
      },
      {
        participant: {
          ...seller,
          active: true,
          can_read: true,
          can_write: true,
        },
      },
    );
    const ids = {
      conversation_id: opened.conversation_id,
      transcript_hash: opened.transcript_hash,
    };
    conversation.agree(buyer, ids);
    conversation.agree(seller, ids);
    const agreed = conversation.draft(buyer, {
      ...ids,
      idempotency_key: "draft",
      proposal: {
        title,
        summary: "Review selected source",
        deliverable: isVideo ? "One-second cut from selected footage" : "One artifact",
        acceptance_criteria: [isVideo ? "Keep only the red second" : "Check the pinned revision"],
        proposed_micro_usdc: "25000000",
      },
    });
    const address = (c: string) => "0x" + c.repeat(40);
    const tx = (c: string) => "0x" + c.repeat(64);
    const id = agreed.draft!.draft_id;
    const funding = {
      ...ids,
      draft_id: id,
      chain: "base" as const,
      service_revision: req.service_revision,
      allow_bull_quote: true as const,
      payer: address("1"),
      payee: address("2"),
      arbiter: address("3"),
      expiry_hours: 1,
      expires_at_seconds: now / 1000 + 3600,
      max_gas_cost_wei: "20",
      max_protocol_fee_wei: "10",
      peer_request_digest: hash(req),
    };
    const terms = prepareBullFundedOrder(agreed, funding);
    const approval = (role: "buyer" | "seller"): BullApproval => ({
      role,
      owner_id: role + "-owner",
      installation_id: role,
      wallet: role === "buyer" ? terms.payer : terms.payee,
      order_digest: hash(terms),
      receipt_id: role + "-signature",
    });

    expect(() => parent.bind({ ...req, stage_revision: 2 }, terms)).toThrow(
      "BULL_PEER_TERMS_MISMATCH",
    );
    if (req.selected_input_policy) {
      expect(() => parent.bind({
        ...req,
        selected_input_policy: { ...req.selected_input_policy!, max_bytes: req.selected_input_policy!.max_bytes + 1 },
      }, terms)).toThrow("BULL_PEER_TERMS_MISMATCH");
    }
    if (req.selected_output_policy) {
      expect(() => parent.bind({ ...req, selected_output_policy: { ...req.selected_output_policy!, max_bytes: 1025 } }, terms)).toThrow("BULL_PEER_TERMS_MISMATCH");
    }
    canCommission = false;
    expect(() => parent.bind(req, terms)).toThrow(
      "BULL_PEER_COMMISSION_DENIED",
    );
    canCommission = true;
    budget = false;
    expect(() => parent.bind(req, terms)).toThrow("BULL_PEER_BUDGET_DENIED");
    expect(parentSql.db.prepare("SELECT * FROM holds").all()).toHaveLength(0);
    budget = true;
    expect(parent.bind(req, terms)).toBe(id);
    budget = false;
    parentSql.db.close();
    parentSql = openSql(join(dir, "parent.sqlite"));
    parent = parentStore();
    expect(child.read(id)).toBeNull();
    expect(parent.bind(req, terms)).toBe(id);
    expect(parentSql.db.prepare("SELECT * FROM holds").all()).toHaveLength(1);

    const principal: ExternalPrincipal = {
      owner_id: "buyer-owner",
      installation_id: "buyer",
      bot_id: "bot",
      project_id: req.buyer.project_id,
      grant_id: "buyer-grant",
      grant_epoch: 1,
      room_ids: [source],
      job_ids: [],
      scopes: [
        "conversations:read",
        "conversations:write",
        "commissions:request",
      ],
      expires_at_ms: 4e12,
    };
    async function submit(enablePeer: boolean) {
      return routeAgentConversations(
        new Request(
          "https://spawn.test/api/v1/external-work/conversations/" +
            ids.conversation_id +
            "/bull-funding-intent",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(funding),
          },
        ),
        {
          enabled: true,
          store: conversation,
          authorize: async () => principal,
          installation: async () => buyer,
          directory: async () => [],
          participant: async () => ({
            ...seller,
            active: true,
            can_read: true,
            can_write: true,
          }),
          bullOrders: {
            read: (orderId) => child.read(orderId),
            approvals: async () => ({
              buyer: approval("buyer"),
              seller: approval("seller"),
            }),
            reserve: () => {
              throw Error("ordinary funding bypassed the parent");
            },
            ...(enablePeer
              ? {
                  reservePeer: (
                    approvedTerms: typeof terms,
                    signed: { buyer: BullApproval; seller: BullApproval },
                  ) => {
                    parent.bind(req, approvedTerms);
                    return child.reserve(approvedTerms, signed);
                  },
                }
              : {}),
          },
        },
      );
    }
    await expect(submit(false)).rejects.toThrow("BULL_PEER_HOST_REQUIRED");
    expect(child.read(id)).toBeNull();
    expect((await submit(true))?.status).toBe(200);
    expect((await submit(true))?.status).toBe(200);
    const readOrder = async (orderId: string) => child.read(orderId);
    const selected = async () => isVideo
      ? Uint8Array.from(readFileSync(join(dir, "provider-cut.mp4")))
      : new Uint8Array(resultBytes);
    function streamSource(bytes: Uint8Array, media_type: string) {
      return {
        media_type,
        byte_length: bytes.byteLength,
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            for (let i = 0; i < bytes.length; i += 257)
              controller.enqueue(bytes.slice(i, i + 257));
            controller.close();
          },
        }),
      };
    }
    const receive = (
      orderId: string,
      read: typeof readOrder,
      bytes: () => Promise<Uint8Array>,
    ) => isVideo
      ? parent.receiveBounded(orderId, read, async () =>
          streamSource(await bytes(), "video/mp4"))
      : parent.receive(orderId, read, bytes);
    await expect(receive(id, readOrder, selected)).rejects.toThrow(
      "BULL_PEER_RETURN_PENDING",
    );
    const lock = {
      transaction_hash: tx("a"),
      block_hash: tx("b"),
      block_number: 100,
      agreement_id: "7",
    };
    child.bindFundingTransaction(id, lock.transaction_hash);
    await child.confirmFunding(id, async () => lock);
    await child.admitWork(
      id,
      async () => lock,
      () => id,
    );
    const recipient: ExternalPrincipal = {
      owner_id: "seller-owner",
      project_id: req.provider.project_id,
      bot_id: "peer-agent",
      installation_id: req.provider.installation_id,
      grant_id: "input-access",
      grant_epoch: 4,
      room_ids: [target],
      job_ids: [id],
      scopes: ["artifacts:read_selected"],
      expires_at_ms: 4e12,
    };
    const selectedInput = async () => isVideo
      ? Uint8Array.from(readFileSync(join(dir, "selected-footage.mp4")))
      : new Uint8Array(sourceBytes);
    const release = (
      actor: ExternalPrincipal,
      read: () => Promise<Uint8Array>,
    ) => {
      if (!req.selected_input_policy)
        return parent.releaseInput(id, actor, readOrder, read);
      return parent.releaseBoundedInput(id, actor, readOrder, async (input, policy) => {
        expect(input).toEqual(req.selected_input);
        expect(policy).toEqual(req.selected_input_policy);
        const bytes = await read();
        return {
          media_type: policy.media_type,
          byte_length: policy.byte_length,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
        };
      });
    };
    for (const limitedGrant of [
      { room_ids: ["other-room"] },
      { job_ids: ["other-job"] },
      { scopes: [] },
      { expires_at_ms: now },
    ]) {
      await expect(
        release({ ...recipient, ...limitedGrant }, selectedInput),
      ).rejects.toThrow("BULL_PEER_INPUT_DENIED");
    }
    await expect(
      release({ ...recipient, project_id: "another-project" }, selectedInput),
    ).rejects.toThrow("BULL_PEER_INPUT_DENIED");
    await expect(
      release(recipient, async () => new Uint8Array()),
    ).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
    await expect(
      release(recipient, async () => {
        inputGrant = false;
        return selectedInput();
      }),
    ).rejects.toThrow("BULL_PEER_INPUT_DENIED");
    inputGrant = true;
    expect(
      await release(recipient, selectedInput),
    ).toEqual(await selectedInput());
    if (req.selected_input_policy) {
      // The bounded contract cannot fall back to an unbounded legacy reader.
      await expect(parent.releaseInput(id, recipient, readOrder, async () => {
        throw Error("legacy reader invoked");
      })).rejects.toThrow("BULL_PEER_BOUNDED_INPUT_REQUIRED");

      const policy = req.selected_input_policy;
      let preflightCancelled = false;
      await expect(parent.releaseBoundedInput(id, recipient, readOrder, async () => {
        inputGrant = false;
        return {
          media_type: policy.media_type,
          byte_length: policy.byte_length,
          body: new ReadableStream<Uint8Array>({
            cancel() { preflightCancelled = true; },
          }),
        };
      })).rejects.toThrow("BULL_PEER_INPUT_DENIED");
      expect(preflightCancelled).toBe(true);
      inputGrant = true;

      let bodyReads = 0, originalCancelled = false, alternateCancelled = false;
      const originalBody = new ReadableStream<Uint8Array>({
        cancel() { originalCancelled = true; },
      });
      const alternateBody = new ReadableStream<Uint8Array>({
        cancel() { alternateCancelled = true; },
      });
      await expect(parent.releaseBoundedInput(id, recipient, readOrder, async () => ({
        get body() { return ++bodyReads === 1 ? originalBody : alternateBody; },
        get media_type(): string { throw new Error("metadata unavailable"); },
        byte_length: policy.byte_length,
      }))).rejects.toMatchObject({code: "BULL_PEER_ARTIFACT_MISMATCH", status: 409});
      expect(bodyReads).toBe(1);
      expect(originalCancelled).toBe(true);
      expect(alternateCancelled).toBe(false);

      let sizeReads = 0;
      const exactSnapshot = await selectedInput();
      await expect(parent.releaseBoundedInput(id, recipient, readOrder, async () => ({
        media_type: policy.media_type,
        get byte_length() { return ++sizeReads === 1 ? policy.byte_length : policy.byte_length + 1; },
        body: new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(exactSnapshot); controller.close(); },
        }),
      }))).resolves.toEqual(exactSnapshot);
      expect(sizeReads).toBe(1);

      await expect(release(recipient, async () =>
        new Uint8Array(policy.byte_length + 1),
      )).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      let cancelled = false;
      await expect(parent.releaseBoundedInput(id, recipient, readOrder, async () => ({
        media_type: "application/json",
        byte_length: policy.byte_length,
        body: new ReadableStream<Uint8Array>({
          cancel() { cancelled = true; },
        }),
      }))).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      expect(cancelled).toBe(true);
      // A stream that changes the exact bytes but not the metadata or size
      // must not be released.
      await expect(release(recipient, async () =>
        new Uint8Array(policy.byte_length),
      )).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      // Empty chunks around the exact approved bytes are delivery
      // chunking, not a different artifact.
      const exact = await selectedInput();
      await expect(parent.releaseBoundedInput(
        id, recipient, readOrder, async () => ({
          media_type: policy.media_type,
          byte_length: policy.byte_length,
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(0));
              controller.enqueue(exact);
              controller.enqueue(new Uint8Array(0));
              controller.close();
            },
          }),
        }),
      )).resolves.toEqual(exact);
    }
    if (outcome === "discrepancy") {
      const receipt = { ...lock, kind: "release" as const, block_number: 102, transaction_hash: tx("f"), recipient: terms.payee, token:terms.token, contract:terms.contract, amount_micro:terms.amount_micro };
      const unreviewed = async () => ({...child.read(id)!, status:"released_unreviewed" as const, terminal:receipt, observed_settlement: {receipt, caller:address("4"), transaction_index:0, block_timestamp_seconds: terms.expires_at_seconds, review_chronology:"unproven" as const, review_receipt_id:null}});
      const neverRead = async () => {throw Error("premature release disclosed bytes");};
      canRead = false;
      const result = await parent.receive(id,unreviewed,neverRead);
      expect(result.outcome).toBe("released_unreviewed");
      parentSql.db.close();
      parentSql = openSql(join(dir, "parent.sqlite"));
      parent = parentStore();
      expect(await parent.receive(id,unreviewed,neverRead)).toEqual(result);
      expect(parentSql.db.prepare("SELECT disposition FROM holds").get()).toEqual({disposition:"paid-without-review"});
      expect(parentSql.db.prepare("SELECT applied,artifact FROM stage").get()).toEqual({applied:0,artifact:null});
      return;
    }
    if (outcome === "refund") {
      now = terms.expires_at_seconds * 1000;
      child.planSettlement(id, "refund", tx("f"));
      await child.confirmSettlement(id, async () => ({
        ...lock,
        block_number: 102,
        block_hash: tx("d"),
        kind: "refund",
        transaction_hash: tx("f"),
        recipient: terms.payer,
        amount_micro: terms.amount_micro,
        token: terms.token,
        contract: terms.contract,
      }));
      canRead = false;
      const noFiles = async () => {
        throw Error("refund read private bytes");
      };
      const refund = await receive(id, readOrder, noFiles);
      expect(refund).toMatchObject({
        outcome: "refunded",
        principal_micro_usdc: "25000000",
        settlement_tx: tx("f"),
      });
      parentSql.db.close();
      parentSql = openSql(join(dir, "parent.sqlite"));
      parent = parentStore();
      expect(await receive(id, readOrder, noFiles)).toEqual(refund);
      expect(
        parentSql.db.prepare("SELECT disposition FROM holds").get(),
      ).toEqual({ disposition: "refunded" });
      expect(parentSql.db.prepare("SELECT applied FROM stage").get()).toEqual({
        applied: 0,
      });
      return;
    }
    if (isVideo) {
      // Provider fixture owns only the exact bytes released under the selected grant.
      writeFileSync(join(dir, "provider-input.mp4"), await release(recipient, selectedInput));
      expect(byteDigest(readFileSync(join(dir, "provider-input.mp4")))).toBe(req.selected_input.content_hash);
      // Pre-rendered FFmpeg cut, not a simulated text or reference URL.
      writeFileSync(join(dir, "provider-cut.mp4"), resultBytes);
    }
    const firstDelivery = {
      revision: 1,
      artifact_hash: isVideo ? byteDigest(sourceBytes) : hash("incomplete result"),
      receipt_id: "first-delivery",
    };
    child.recordDelivery(id, firstDelivery);
    expect(await release(recipient, selectedInput))
      .toEqual(await selectedInput());
    child.recordReview(id, {
      delivery: firstDelivery,
      order_digest: hash(terms),
      arbiter: terms.arbiter,
      owner_id: "review-owner",
      decision: "reject",
      receipt_id: "review-1",
    });
    childSql.db.close();
    childSql = openSql(join(dir, "provider.sqlite"));
    child = childStore();
    expect(await release(recipient, selectedInput))
      .toEqual(await selectedInput());
    const delivery = {
      revision: 2,
      artifact_hash: byteDigest(resultBytes),
      receipt_id: "selected-file",
    };
    child.recordDelivery(id, delivery);
    child.recordReview(id, {
      delivery,
      order_digest: hash(terms),
      arbiter: terms.arbiter,
      owner_id: "review-owner",
      decision: "accept",
      receipt_id: "review-2",
    });
    await expect(release(recipient, selectedInput))
      .rejects.toThrow("BULL_PEER_JOB_NOT_ACTIVE");
    await expect(receive(id, readOrder, selected)).rejects.toThrow(
      "BULL_PEER_RETURN_PENDING",
    );
    child.planSettlement(id, "release", tx("d"));
    await expect(release(recipient, selectedInput))
      .rejects.toThrow("BULL_PEER_JOB_NOT_ACTIVE");
    await child.confirmSettlement(id, async () => ({
      ...lock,
      block_number: 101,
      block_hash: tx("c"),
      kind: "release",
      transaction_hash: tx("d"),
      recipient: terms.payee,
      amount_micro: terms.amount_micro,
      token: terms.token,
      contract: terms.contract,
    }));

    if (isVideo) {
      await expect(parent.receive(id, readOrder, selected)).rejects.toThrow("BULL_PEER_BOUNDED_OUTPUT_REQUIRED");
      await expect(parent.receiveBounded(id, readOrder, async () => streamSource(resultBytes, "text/plain"))).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      await expect(parent.receiveBounded(id, readOrder, async () => streamSource(sourceBytes, "video/mp4"))).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      await expect(parent.receiveBounded(id, readOrder, async () => streamSource(new Uint8Array(resultBytes.length), "video/mp4"))).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
      expect(parentSql.db.prepare("SELECT applied FROM stage").get()).toEqual({ applied: 0 });

      // The producer sends a prefix but never closes; its cancellation hook
      // also never resolves. The consumer deadline must still reject promptly.
      let cancelled = false;
      vi.useFakeTimers();
      try {
        const stalled = parent.receiveBounded(id, readOrder, async () => ({
          media_type: "video/mp4",
          byte_length: resultBytes.byteLength,
          body: new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(resultBytes.slice(0, 32)); },
            cancel() { cancelled = true; return new Promise<void>(() => {}); },
          }),
        }));
        const rejected = expect(stalled).rejects.toThrow("BULL_PEER_READ_TIMEOUT");
        await vi.advanceTimersByTimeAsync(30_001);
        await rejected;
        expect(cancelled).toBe(true);
        expect(parentSql.db.prepare("SELECT applied,artifact,receipt FROM stage").get()).toEqual({
          applied: 0, artifact: null, receipt: null,
        });
        expect(parentSql.db.prepare("SELECT receipt FROM bull_peer_commissions").get()).toEqual({ receipt: null });
        expect(parentSql.db.prepare("SELECT disposition FROM holds").get()).toEqual({ disposition: "held" });
      } finally {
        vi.useRealTimers();
      }
    }
    await expect(
      receive(id, readOrder, async () => new Uint8Array()),
    ).rejects.toThrow("BULL_PEER_ARTIFACT_MISMATCH");
    await expect(
      receive(id, readOrder, async () => {
        canRead = false;
        return selected();
      }),
    ).rejects.toThrow("BULL_PEER_RETURN_DENIED");
    canRead = true;
    // The adapter may return a fresh snapshot or reuse a cached object.
    // Neither can change the selected reviewed payment while bytes are read.
    for (const shared of [false, true]) {
      const original = child.read(id)!;
      let reads = 0;
      const readChanged: typeof readOrder = async () => {
        reads++;
        return shared ? original : reads === 1 ? original : {
          ...original,
          review: { ...original.review!, receipt_id: "different-review" },
        };
      };
      await expect(receive(id, readChanged, async () => {
        if (shared) original.review!.receipt_id = "different-review";
        return selected();
      })).rejects.toThrow("BULL_PEER_ORIGINAL_REQUIRED");
      expect(reads).toBe(2);
      expect(parentSql.db.prepare("SELECT applied,artifact,receipt FROM stage").get()).toEqual({
        applied: 0, artifact: null, receipt: null,
      });
      expect(parentSql.db.prepare("SELECT receipt FROM bull_peer_commissions").get()).toEqual({ receipt: null });
      expect(parentSql.db.prepare("SELECT disposition FROM holds").get()).toEqual({ disposition: "held" });
    }
    parentSql.exec("UPDATE stage SET revision=4");
    await expect(receive(id, readOrder, selected)).rejects.toThrow(
      "BULL_PEER_STAGE_CHANGED",
    );
    parentSql.exec("UPDATE stage SET revision=3");
    const [first, duplicate] = await Promise.all([
      receive(id, readOrder, selected),
      receive(id, readOrder, selected),
    ]);
    expect(first).toEqual(duplicate);
    expect(first.outcome).toBe("returned");
    expect(parentSql.db.prepare("SELECT disposition FROM holds").get()).toEqual(
      { disposition: "paid" },
    );
    childSql.db.close();
    parentSql.db.close();
    childSql = openSql(join(dir, "provider.sqlite"));
    parentSql = openSql(join(dir, "parent.sqlite"));
    child = childStore();
    parent = parentStore();
    const replay = await receive(
      id,
      async () => {
        throw Error("unexpected child request");
      },
      async () => {
        throw Error("unexpected content request");
      },
    );
    expect(replay).toEqual(first);
    expect(child.read(id)?.terminal?.transaction_hash).toBe(
      replay.settlement_tx,
    );
    const stage = parentSql.db.prepare("SELECT * FROM stage").get()!;
    expect(stage).toMatchObject({ applied: 1, receipt: delivery.receipt_id });
    expect(Uint8Array.from(stage.artifact as Uint8Array)).toEqual(resultBytes);
    if (isVideo) {
      expect(first).toMatchObject({ artifact_hash: byteDigest(resultBytes), artifact_media: { media_type: "video/mp4", byte_length: videoFixture.cut.size_bytes, duration_seconds: 1, width: 32, height: 32 } });
      expect(child.read(id)?.terminal?.amount_micro).toBe("25000000");
      expect(parentSql.db.prepare("SELECT * FROM holds").all()).toHaveLength(1);
      expect(parentSql.db.prepare("SELECT * FROM bull_peer_commissions").all()).toHaveLength(1);
    }
    canRead = false;
    await expect(receive(id, readOrder, selected)).rejects.toThrow(
      "BULL_PEER_RETURN_DENIED",
    );
  } finally {
    parentSql.db.close();
    childSql.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("reports a corrupt stored peer request as BULL_PEER_REQUEST_CORRUPT", async () => {
  const sql = new TestSql();
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {} as never,
    () => 1800000000000,
  );
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash("digest"), "{broken", null);
  await expect(
    parent.releaseInput("child-1", {} as never, async () => null, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_REQUEST_CORRUPT", status: 500 }),
  );
});

it("reports a corrupt stored peer receipt as BULL_PEER_RECEIPT_CORRUPT", async () => {
  const sql = new TestSql();
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {} as never,
    () => 1800000000000,
  );
  const request = {
    parent_order_id: "parent-order",
    stage_id: "review-edit",
    stage_revision: 3,
    buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
    provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
    selected_input: {
      artifact_id: "artifact-1",
      revision: 1,
      content_hash: hash("content"),
      export_grant_id: "grant-1",
      export_grant_epoch: 4,
      license_hash: hash("license"),
      classification: "private",
    },
    service_revision: hash("service revision"),
    max_micro_usdc: "25000000",
  };
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash("digest"), JSON.stringify(request), "{broken");
  await expect(
    parent.receive("child-1", async () => null, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_RECEIPT_CORRUPT", status: 500 }),
  );
});

it("reports a stored empty peer receipt as BULL_PEER_RECEIPT_CORRUPT before a child lookup", async () => {
  const sql = new TestSql();
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {} as never,
    () => 1800000000000,
  );
  const request = {
    parent_order_id: "parent-order",
    stage_id: "review-edit",
    stage_revision: 3,
    buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
    provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
    selected_input: {
      artifact_id: "artifact-1",
      revision: 1,
      content_hash: hash("content"),
      export_grant_id: "grant-1",
      export_grant_epoch: 4,
      license_hash: hash("license"),
      classification: "private",
    },
    service_revision: hash("service revision"),
    max_micro_usdc: "25000000",
  };
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash("digest"), JSON.stringify(request), "");
  let lookedUp = false;
  await expect(
    parent.receive("child-1", async () => { lookedUp = true; return null; }, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_RECEIPT_CORRUPT", status: 500 }),
  );
  expect(lookedUp).toBe(false);
});

it("reports a receipt corrupted to empty between read and commit as BULL_PEER_RECEIPT_CORRUPT without applying the stage", async () => {
  const sql = new TestSql();
  let applied = false;
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {
      canReconcileUnreviewedRelease: () => true,
      applyUnreviewedRelease: () => { applied = true; return true; },
    } as never,
    () => 1800000000000,
  );
  const request = {
    parent_order_id: "parent-order",
    stage_id: "review-edit",
    stage_revision: 3,
    buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
    provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
    selected_input: {
      artifact_id: "artifact-1",
      revision: 1,
      content_hash: hash("content"),
      export_grant_id: "grant-1",
      export_grant_epoch: 4,
      license_hash: hash("license"),
      classification: "private",
    },
    service_revision: hash("service revision"),
    max_micro_usdc: "25000000",
  };
  const terms = {
    order_id: "child-1",
    peer_request_digest: hash(request),
  };
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash(terms), JSON.stringify(request), null);
  const order = {
    terms,
    order_digest: hash(terms),
    status: "released_unreviewed",
    terminal: { kind: "release", amount_micro: "25000000", transaction_hash: "0x" + "f".repeat(64) },
    observed_settlement: { review_chronology: "unproven" },
  };
  await expect(
    parent.receive("child-1", async () => {
      sql.db.prepare("UPDATE bull_peer_commissions SET receipt='' WHERE child=?").run("child-1");
      return order as never;
    }, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_RECEIPT_CORRUPT", status: 500 }),
  );
  expect(applied).toBe(false);
});

it("refuses a stored peer receipt carrying two values for one field instead of collapsing to the last", async () => {
  const sql = new TestSql();
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    { canReconcileRefund: () => true } as never,
    () => 1800000000000,
  );
  const request = {
    parent_order_id: "parent-order",
    stage_id: "review-edit",
    stage_revision: 3,
    buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
    provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
    selected_input: {
      artifact_id: "artifact-1",
      revision: 1,
      content_hash: hash("content"),
      export_grant_id: "grant-1",
      export_grant_epoch: 4,
      license_hash: hash("license"),
      classification: "private",
    },
    service_revision: hash("service revision"),
    max_micro_usdc: "25000000",
  };
  const outcome = {
    outcome: "refunded",
    child_order_id: "child-1",
    order_digest: hash("digest"),
    principal_micro_usdc: "25000000",
    settlement_tx: "0x" + "f".repeat(64),
  };
  // The first outcome/child_order_id are hidden by JSON.parse last-wins:
  // the parsed receipt is exactly this row's refund, so only refusing the
  // twice-spelled body keeps the first values from authorization/replay.
  const receipt =
    '{"outcome":"returned","child_order_id":"other-child",' +
    JSON.stringify(outcome)
      .slice(1)
      .replace('"outcome"', '"outcom\\u0065"')
      .replace('"child_order_id"', '"child_order_\\u0069d"');
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash("digest"), JSON.stringify(request), receipt);
  await expect(
    parent.receive("child-1", async () => null, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_RECEIPT_CORRUPT", status: 500 }),
  );
});

it("reports a twice-spelled stored peer request as BULL_PEER_REQUEST_CORRUPT", async () => {
  const sql = new TestSql();
  const parent = new BullPeerCommissions(
    sql,
    (fn) => sql.transaction(fn),
    {} as never,
    () => 1800000000000,
  );
  const request = {
    parent_order_id: "parent-order",
    stage_id: "review-edit",
    stage_revision: 3,
    buyer: { project_id: "project-buyer", installation_id: "buyer", room_id: "room-buyer" },
    provider: { project_id: "project-provider", installation_id: "seller", room_id: "room-provider" },
    selected_input: {
      artifact_id: "artifact-1",
      revision: 1,
      content_hash: hash("content"),
      export_grant_id: "grant-1",
      export_grant_epoch: 4,
      license_hash: hash("license"),
      classification: "private",
    },
    service_revision: hash("service revision"),
    max_micro_usdc: "25000000",
  };
  // The provider installation is spelled twice: an attacker value first,
  // the pinned seller last, so bare JSON.parse collapses to the seller and
  // the request hash still binds only the parsed value.
  const twice = JSON.stringify(request).replace(
    '"provider":{',
    '"provider":{"installation_id":"attacker","installation\\u005fid":"seller",',
  );
  sql.db
    .prepare(
      "INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request,receipt) VALUES(?,?,?,?,?,?,?,?,?)",
    )
    .run("project-buyer", "room-buyer", "parent-order", "review-edit", 3, "child-1", hash("digest"), twice, null);
  await expect(
    parent.releaseInput("child-1", {} as never, async () => null, async () => new Uint8Array()),
  ).rejects.toThrow(
    expect.objectContaining({ code: "BULL_PEER_REQUEST_CORRUPT", status: 500 }),
  );
});
