import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike, parseStoredJson } from "../common";
import { inspectGeneratedMediaBytes } from "../social/media-export";
import { inputReferenceSchema } from "../commissioning/contracts";
import type { BullFundedTerms, BullOrder } from "./bull-funded-order";
import { idSchema, type ExternalPrincipal } from "./contracts";

const positiveRevision = z.number().int().positive().safe();
const endpoint = z
  .object({
    project_id: idSchema,
    room_id: idSchema,
    installation_id: idSchema,
  })
  .strict();

// Reuse the existing external-work media ceiling. These are byte limits,
// not a new financial or publication mandate.
const maxSelectedInputBytes = 16 * 1024 * 1024;
const maxSelectedInputChunks = 65536;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!;
const typedArraySet = typedArrayPrototype.set as (
  this: Uint8Array,
  array: ArrayLike<number>,
  targetOffset?: number,
) => void;

function snapshotBytes(value: unknown): Uint8Array<ArrayBuffer> {
  try {
    if (typedArrayTag.call(value) !== "Uint8Array") throw TypeError();
    const length = typedArrayLength.call(value) as number;
    const out = new Uint8Array(new ArrayBuffer(length));
    typedArraySet.call(out, value as Uint8Array);
    return out;
  } catch {
    throw new DomainError("BULL_PEER_ARTIFACT_MISMATCH", 409);
  }
}

function copyChunk(target: Uint8Array, offset: number, value: unknown): number {
  try {
    if (typedArrayTag.call(value) !== "Uint8Array") throw TypeError();
    const length = typedArrayLength.call(value) as number;
    // An empty chunk is delivery chunking, not different bytes: the exact
    // total length, chunk-count cap, deadline and hash/media checks below
    // still bound the stream, so an occasional empty chunk around the
    // exact approved bytes must not refuse the artifact.
    if (length < 0 || length > target.byteLength - offset) throw RangeError();
    typedArraySet.call(target, value as Uint8Array, offset);
    return length;
  } catch {
    throw new DomainError("BULL_PEER_ARTIFACT_MISMATCH", 409);
  }
}
const inputByteCount = z.number().int().positive().max(maxSelectedInputBytes);
export const bullPeerSelectedInputPolicy = z
  .object({
    schema: z.literal("bull_peer_selected_input.v1"),
    media_type: z.enum([
      "text/plain",
      "application/json",
      "image/png",
      "image/jpeg",
      "image/webp",
      "video/mp4",
      "application/octet-stream",
    ]),
    byte_length: inputByteCount,
    max_bytes: inputByteCount,
  })
  .strict()
  .refine((policy) => policy.byte_length <= policy.max_bytes);
export type BullPeerSelectedInputPolicy = z.infer<typeof bullPeerSelectedInputPolicy>;

/** The parent approves the output type and ceiling before its exact bytes exist.
 * The delivery/review journal subsequently commits their SHA-256. */
export const bullPeerSelectedOutputPolicy = z
  .object({
    schema: z.literal("bull_peer_selected_output.v1"),
    media_type: z.literal("video/mp4"),
    max_bytes: inputByteCount,
  })
  .strict();
export type BullPeerSelectedOutputPolicy = z.infer<typeof bullPeerSelectedOutputPolicy>;

export interface BullPeerSelectedInputSource {
  // Authoritative storage metadata, not a claim from the recipient.
  media_type: string;
  byte_length: number;
  body: ReadableStream<Uint8Array>;
}

const positiveMicroUsdc = /^[1-9][0-9]{0,18}$/;

// The parsed request and cloned terms contain only JSON-style data. Freeze
// every nested record so the same digest and values reach both callbacks.
function freezePeerData<T>(value: T): T {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const proto = Object.getPrototypeOf(item);
    if (!Array.isArray(item) && proto !== Object.prototype && proto !== null)
      throw new TypeError("Non-data peer binding");
    pending.push(...Object.values(item));
    Object.freeze(item);
  }
  return value;
}

/** Read exactly the authoritative storage length, never the whole unchecked
 * object. One deadline covers the consumer; stream cancellation cannot hold
 * a completed/rejected request open. The host must also bound storage opening. */
async function boundedPeerArtifact(
  source: BullPeerSelectedInputSource,
  mediaType: string,
  maxBytes: number,
  check: () => void,
  expectedSize?: number,
  preflight?: () => Promise<void>,
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let body: ReadableStream<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let complete = false;
  try {
    let sourceMediaType: unknown, byteLength: unknown;
    try {
      assert(source !== null && typeof source === "object" && !Array.isArray(source),
        "BULL_PEER_ARTIFACT_MISMATCH", 409);
      // Retain the actual opened body before reading metadata: a metadata
      // accessor can fail, or the preflight can revoke the read. Neither
      // path may re-read a mutable body property and cancel another stream.
      const opened = source.body;
      if (opened !== null && typeof opened === "object") body = opened;
      sourceMediaType = source.media_type;
      byteLength = source.byte_length;
    } catch {
      throw new DomainError("BULL_PEER_ARTIFACT_MISMATCH", 409);
    }
    if (preflight) await preflight();
    assert(
      sourceMediaType === mediaType &&
        typeof byteLength === "number" &&
        Number.isSafeInteger(byteLength) &&
        byteLength > 0 &&
        byteLength <= maxBytes &&
        (expectedSize === undefined || byteLength === expectedSize) &&
        body !== undefined,
      "BULL_PEER_ARTIFACT_MISMATCH", 409,
    );
    check();
    try {
      reader = ReadableStream.prototype.getReader.call(body) as ReadableStreamDefaultReader<Uint8Array>;
    } catch {
      throw new DomainError("BULL_PEER_ARTIFACT_MISMATCH", 409);
    }
    const bytes = new Uint8Array(byteLength);
    const deadline = Date.now() + 30_000;
    const timeout = () => new DomainError("BULL_PEER_READ_TIMEOUT", 408);
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timeout()), 30_000);
    });
    const consume = async () => {
      let offset = 0, chunks = 0;
      for (;;) {
        if (Date.now() >= deadline) throw timeout();
        const part = await reader!.read();
        if (Date.now() >= deadline) throw timeout();
        check();
        if (part.done) break;
        assert(++chunks <= maxSelectedInputChunks, "BULL_PEER_ARTIFACT_MISMATCH", 409);
        offset += copyChunk(bytes, offset, part.value);
      }
      assert(offset === bytes.byteLength, "BULL_PEER_ARTIFACT_MISMATCH", 409);
      complete = true;
      return bytes;
    };
    return await Promise.race([consume(), expired]);
  } finally {
    clearTimeout(timer);
    try {
      if (reader) {
        if (!complete) void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      } else if (body) {
        void ReadableStream.prototype.cancel.call(body).catch(() => undefined);
      }
    } catch {
      // A rejected storage stream must not mask the original error.
    }
  }
}

function videoEvidence(bytes: Uint8Array) {
  let measured: ReturnType<typeof inspectGeneratedMediaBytes>;
  try {
    measured = inspectGeneratedMediaBytes(bytes);
  } catch {
    throw new DomainError("BULL_PEER_MEDIA_INVALID", 422);
  }
  assert(
    measured.mime_type === "video/mp4" && "duration_seconds" in measured &&
      typeof measured.duration_seconds === "number" &&
      measured.duration_seconds > 0,
    "BULL_PEER_MEDIA_INVALID", 422,
  );
  return {
    media_type: "video/mp4" as const,
    byte_length: bytes.byteLength,
    duration_seconds: measured.duration_seconds,
    width: measured.width,
    height: measured.height,
  };
}

export const peerCommissionRequest = z
  .object({
    parent_order_id: idSchema,
    stage_id: idSchema,
    stage_revision: positiveRevision,
    buyer: endpoint,
    provider: endpoint,
    selected_input: inputReferenceSchema,
    // Optional only to retain the exact hash of historical requests. New
    // media transfers must use the versioned bounded release entrypoint.
    selected_input_policy: bullPeerSelectedInputPolicy.optional(),
    selected_output_policy: bullPeerSelectedOutputPolicy.optional(),
    service_revision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    max_micro_usdc: z.string().regex(/^[1-9][0-9]{0,18}$/),
  })
  .strict();

export type PeerCommissionRequest = z.infer<typeof peerCommissionRequest>;

type PeerReturn = {
  outcome: "returned";
  child_order_id: string;
  order_digest: string;
  job_id: string;
  artifact_hash: string;
  artifact_revision: number;
  delivery_receipt_id: string;
  review_receipt_id: string;
  artifact_media?: { media_type: "video/mp4"; byte_length: number; duration_seconds: number; width: number; height: number };
  settlement_tx: string;
  disposition_tx?: string;
};

type PeerRefund = {
  outcome: "refunded";
  child_order_id: string;
  order_digest: string;
  principal_micro_usdc: string;
  settlement_tx: string;
  disposition_tx?: string;
};
type UnreviewedPayment = Omit<PeerRefund, "outcome"> & {
  outcome: "released_unreviewed";
};
type PeerOutcome = PeerReturn | PeerRefund | UnreviewedPayment;

interface ParentAuthority {
  /** Check current authority for the parent stage, selected input and service endpoints. Check available funds in reserveBudget only. */
  canCommission(
    request: PeerCommissionRequest,
    terms: BullFundedTerms,
  ): boolean;
  /** Reserve this child against the parent budget in the same SQL transaction. */
  reserveBudget(
    request: PeerCommissionRequest,
    terms: BullFundedTerms,
  ): boolean;
  /** Resolve the current recipient installation and its grant to this input in the source authority. */
  canReleaseInput(
    request: PeerCommissionRequest,
    recipient: ExternalPrincipal,
  ): boolean;
  /** Verify the grant to read these specific returned bytes for the named parent. */
  canReceive(request: PeerCommissionRequest, result: PeerReturn): boolean;
  /** Authorize reconciliation of the parent financial hold without granting access to files. */
  canReconcileRefund(
    request: PeerCommissionRequest,
    refund: PeerRefund,
  ): boolean;
  /** Reconcile paid principal without selecting bytes or advancing the parent stage. */
  canReconcileUnreviewedRelease?(
    request: PeerCommissionRequest,
    result: UnreviewedPayment,
  ): boolean;
  applyUnreviewedRelease?(
    request: PeerCommissionRequest,
    result: UnreviewedPayment,
  ): boolean;
  /** Close the original hold against the verified refund. Keep fees separate and leave the stage unadvanced. */
  applyRefund(request: PeerCommissionRequest, refund: PeerRefund): boolean;
  /** Account for the original hold, retain the selected bytes and advance the expected stage atomically. */
  apply(
    request: PeerCommissionRequest,
    result: PeerReturn,
    bytes: Uint8Array,
  ): boolean;
}

type Link = {
  child: string;
  digest: string;
  request: string;
  receipt: string | null;
};

/** Parent-side host API. Source the child order from its authenticated journal. Network
 * dispatch and signing happen outside the parent transaction, after its binding is durable. */
export class BullPeerCommissions {
  constructor(
    private sql: SqlLike,
    private transaction: <T>(run: () => T) => T,
    private parent: ParentAuthority,
    private now: () => number = Date.now,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_peer_commissions(
      source_project TEXT NOT NULL, source_room TEXT NOT NULL, parent_order TEXT NOT NULL,
      stage TEXT NOT NULL, revision INTEGER NOT NULL, child TEXT UNIQUE NOT NULL,
      digest TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT,
      PRIMARY KEY(source_project,source_room,parent_order,stage,revision))`);
  }

  bind(rawRequest: PeerCommissionRequest, rawTerms: BullFundedTerms) {
    let request: PeerCommissionRequest;
    try {
      const parsed = peerCommissionRequest.safeParse(rawRequest);
      assert(parsed.success, "BULL_PEER_COMMISSION_INVALID", 422);
      request = freezePeerData(parsed.data);
    } catch {
      throw new DomainError("BULL_PEER_COMMISSION_INVALID", 422);
    }
    let terms: BullFundedTerms;
    let orderDigest: string;
    try {
      assert(rawTerms !== null && typeof rawTerms === "object" && !Array.isArray(rawTerms),
        "BULL_PEER_TERMS_MISMATCH", 409);
      // Capture accessor reads once, before any authorization callback.
      // Unsupported objects, cycles and unsafe canonical inputs fail closed.
      terms = structuredClone(rawTerms);
      orderDigest = hash(terms);
      terms = freezePeerData(terms);
    } catch {
      throw new DomainError("BULL_PEER_TERMS_MISMATCH", 409);
    }
    const childOrderId = terms.order_id;
    assert(
      (request.buyer.project_id !== request.provider.project_id ||
        request.buyer.room_id !== request.provider.room_id) &&
        request.buyer.installation_id !== request.provider.installation_id &&
        typeof childOrderId === "string" && idSchema.safeParse(childOrderId).success &&
        request.buyer.installation_id === terms.buyer_installation &&
        request.provider.installation_id === terms.seller_installation &&
        request.parent_order_id !== childOrderId &&
        request.service_revision === terms.service_revision &&
        terms.peer_request_digest === hash(request) &&
        terms.chain === "base" &&
        terms.currency === "usdc" &&
        typeof terms.amount_micro === "string" &&
        positiveMicroUsdc.test(terms.amount_micro) &&
        BigInt(terms.amount_micro) <= BigInt(request.max_micro_usdc),
      "BULL_PEER_TERMS_MISMATCH",
      409,
    );
    const slot = [
      request.buyer.project_id,
      request.buyer.room_id,
      request.parent_order_id,
      request.stage_id,
      request.stage_revision,
    ] as const;
    return this.transaction(() => {
      assert(
        this.parent.canCommission(request, terms) === true,
        "BULL_PEER_COMMISSION_DENIED",
        403,
      );
      const prior = rows<Link>(
        this.sql,
        `SELECT child,digest,request,receipt FROM bull_peer_commissions
        WHERE child=? OR (source_project=? AND source_room=? AND parent_order=? AND stage=? AND revision=?)`,
        childOrderId,
        ...slot,
      );
      if (prior.length) {
        assert(
          prior.length === 1 &&
            prior[0].child === childOrderId &&
            prior[0].digest === orderDigest,
          "BULL_PEER_ORIGINAL_REQUIRED",
          409,
        );
      } else {
        assert(
          this.parent.reserveBudget(request, terms) === true,
          "BULL_PEER_BUDGET_DENIED",
          409,
        );
        this.sql.exec(
          `INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request)
          VALUES(?,?,?,?,?,?,?,?)`,
          ...slot,
          childOrderId,
          orderDigest,
          JSON.stringify(request),
        );
      }
      return childOrderId;
    });
  }

  private decodeRequest(body: string): PeerCommissionRequest {
    try {
      return peerCommissionRequest.parse(parseStoredJson(body));
    } catch {
      throw new DomainError("BULL_PEER_REQUEST_CORRUPT", 500);
    }
  }

  private decodeReceipt(body: string, link: Pick<Link, "child" | "digest">): PeerOutcome {
    let parsed: unknown;
    try {
      parsed = parseStoredJson(body);
    } catch {
      throw new DomainError("BULL_PEER_RECEIPT_CORRUPT", 500);
    }
    // The row's child/digest are the commission identity every lookup keys
    // on, so a replayed receipt must be that row's outcome: a receipt
    // swapped in from another child (or a shapeless/unknown outcome) must
    // not be authorized and returned as this child's result. commitOutcome
    // only ever writes outcomes built from this row's child and digest.
    const receipt = parsed as Partial<PeerOutcome> & Record<string, unknown>;
    const text = (value: unknown) =>
      typeof value === "string" && value.length > 0;
    const sound =
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      receipt.child_order_id === link.child &&
      receipt.order_digest === link.digest &&
      text(receipt.settlement_tx) &&
      (receipt.disposition_tx === undefined || text(receipt.disposition_tx)) &&
      (receipt.outcome === "returned"
        ? receipt.job_id === link.child &&
          text(receipt.artifact_hash) &&
          Number.isSafeInteger(receipt.artifact_revision) &&
          (receipt.artifact_revision as number) > 0 &&
          text(receipt.delivery_receipt_id) &&
          text(receipt.review_receipt_id)
        : (receipt.outcome === "refunded" ||
            receipt.outcome === "released_unreviewed") &&
          typeof receipt.principal_micro_usdc === "string" &&
          /^[0-9]{1,19}$/.test(receipt.principal_micro_usdc));
    if (!sound) throw new DomainError("BULL_PEER_RECEIPT_CORRUPT", 500);
    return receipt as PeerOutcome;
  }

  private original(childOrderId: string) {
    assert(typeof childOrderId === "string" && idSchema.safeParse(childOrderId).success,
      "BULL_PEER_ORDER_UNKNOWN", 404);
    const link = rows<Link>(
      this.sql,
      "SELECT child,digest,request,receipt FROM bull_peer_commissions WHERE child=?",
      childOrderId,
    )[0];
    assert(link, "BULL_PEER_ORDER_UNKNOWN", 404);
    return {
      ...link,
      request: this.decodeRequest(link.request),
    };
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

  private inputAccess(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
  ) {
    const link = this.original(childOrderId);
    const request = link.request;
    const checkRecipient = () => {
      assert(
        recipient.project_id === request.provider.project_id &&
          recipient.installation_id === request.provider.installation_id &&
          recipient.room_ids.includes(request.provider.room_id) &&
          (!recipient.job_ids.length ||
            recipient.job_ids.includes(childOrderId)) &&
          recipient.expires_at_ms > this.nowMs("BULL_PEER_INPUT_DENIED", 403) &&
          recipient.scopes.includes("artifacts:read_selected") &&
          this.parent.canReleaseInput(request, recipient) === true,
        "BULL_PEER_INPUT_DENIED",
        403,
      );
    };
    const checkJob = async () => {
      const order = await readChild(childOrderId);
      assert(
        order?.terms.order_id === childOrderId &&
          order.order_digest === link.digest &&
          hash(order.terms) === link.digest &&
          order.terms.peer_request_digest === hash(request) &&
          order.job_id === childOrderId &&
          (order.status === "funded" ||
            order.status === "delivered" ||
            (order.status === "reviewed" &&
              order.review?.decision === "reject")) &&
          order.terms.expires_at_seconds * 1000 >
            this.nowMs("BULL_PEER_JOB_NOT_ACTIVE", 409) &&
          order.approvals.seller.owner_id === recipient.owner_id,
        "BULL_PEER_JOB_NOT_ACTIVE",
        409,
      );
      checkRecipient();
    };
    return { request, checkRecipient, checkJob };
  }

  /** Historical request reader. It cannot be used to bypass the byte policy
   * of a newly pinned selected input. */
  async releaseInput(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
    readFile: (
      input: PeerCommissionRequest["selected_input"],
    ) => Promise<Uint8Array>,
  ) {
    const { request, checkRecipient, checkJob } = this.inputAccess(
      childOrderId, recipient, readChild,
    );
    checkRecipient();
    assert(!request.selected_input_policy, "BULL_PEER_BOUNDED_INPUT_REQUIRED", 409);
    await checkJob();
    const input = Object.freeze({ ...request.selected_input });
    const file = await readFile(input);
    const bytes = snapshotBytes(file);
    assert(
      "sha256:" + bytesToHex(sha256(bytes)) === input.content_hash,
      "BULL_PEER_ARTIFACT_MISMATCH",
      409,
    );
    await checkJob();
    checkRecipient();
    return bytes;
  }

  /** Read only the originally selected revision. The host opens its
   * authenticated storage object using the exact signed policy; bytes cannot
   * be handed to the recipient until the full digest and current grant pass. */
  async releaseBoundedInput(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
    readFile: (
      input: Readonly<PeerCommissionRequest["selected_input"]>,
      policy: Readonly<BullPeerSelectedInputPolicy>,
    ) => Promise<BullPeerSelectedInputSource>,
  ) {
    const { request, checkRecipient, checkJob } = this.inputAccess(
      childOrderId, recipient, readChild,
    );
    checkRecipient();
    assert(request.selected_input_policy, "BULL_PEER_INPUT_POLICY_REQUIRED", 409);
    const policy = Object.freeze({ ...request.selected_input_policy });
    const input = Object.freeze({ ...request.selected_input });
    await checkJob();
    const source = await readFile(input, policy);
    const bytes = await boundedPeerArtifact(
      source,
      policy.media_type,
      policy.max_bytes,
      checkRecipient,
      policy.byte_length,
      checkJob,
    );
    assert(
      "sha256:" + bytesToHex(sha256(bytes)) === input.content_hash,
      "BULL_PEER_ARTIFACT_MISMATCH", 409,
    );
    if (policy.media_type === "video/mp4") videoEvidence(bytes);
    await checkJob();
    checkRecipient();
    return bytes;
  }

  private commitOutcome(
    link: ReturnType<BullPeerCommissions["original"]>,
    result: PeerOutcome,
    apply: () => boolean,
  ) {
    return this.transaction(() => {
      this.authorizeOutcome(link.request, result);
      const current = this.original(link.child);
      if (current.receipt !== null) {
        assert(
          hash(this.decodeReceipt(current.receipt, current)) === hash(result),
          "BULL_PEER_ORIGINAL_REQUIRED",
          409,
        );
      } else {
        assert(apply() === true, "BULL_PEER_STAGE_CHANGED", 409);
        this.sql.exec(
          "UPDATE bull_peer_commissions SET receipt=? WHERE child=?",
          JSON.stringify(result),
          link.child,
        );
      }
      return result;
    });
  }

  private authorizeOutcome(
    request: PeerCommissionRequest,
    result: PeerOutcome,
  ) {
    const permitted =
      result.outcome === "released_unreviewed"
        ? this.parent.canReconcileUnreviewedRelease?.(request, result)
        : result.outcome === "refunded"
          ? this.parent.canReconcileRefund(request, result)
          : this.parent.canReceive(request, result);
    assert(permitted === true, "BULL_PEER_RETURN_DENIED", 403);
  }

  async receive(
    childOrderId: string,
    readChild: (id: string) => Promise<BullOrder | null>,
    readSelectedBytes: (
      request: PeerCommissionRequest,
      result: PeerReturn,
    ) => Promise<Uint8Array>,
  ): Promise<PeerOutcome> {
    return this.receiveOriginal(childOrderId, readChild, { legacy: readSelectedBytes });
  }

  /** New video orders use a bounded private artifact source, not inline JSON or
   * an arbitrary URL. The host supplies current authorization and exact storage. */
  async receiveBounded(
    childOrderId: string,
    readChild: (id: string) => Promise<BullOrder | null>,
    readSelectedSource: (
      request: PeerCommissionRequest,
      result: PeerReturn,
    ) => Promise<BullPeerSelectedInputSource>,
  ): Promise<PeerOutcome> {
    return this.receiveOriginal(childOrderId, readChild, { bounded: readSelectedSource });
  }

  private async receiveOriginal(
    childOrderId: string,
    readChild: (id: string) => Promise<BullOrder | null>,
    read: {
      legacy?: (request: PeerCommissionRequest, result: PeerReturn) => Promise<Uint8Array>;
      bounded?: (request: PeerCommissionRequest, result: PeerReturn) => Promise<BullPeerSelectedInputSource>;
    },
  ): Promise<PeerOutcome> {
    const link = this.original(childOrderId);
    const request = link.request;
    if (link.receipt !== null) {
      const result: PeerOutcome = this.decodeReceipt(link.receipt, link);
      this.authorizeOutcome(request, result);
      return result;
    }

    const order = await readChild(childOrderId);
    assert(
      order?.terms.order_id === childOrderId &&
        order.order_digest === link.digest &&
        hash(order.terms) === link.digest &&
        order.terms.peer_request_digest === hash(request),
      "BULL_PEER_ORIGINAL_REQUIRED",
      409,
    );
    const disposition = order.deferred_credit
      ? { disposition_tx: order.deferred_credit.receipt.transaction_hash }
      : {};
    if (
      order.status === "released_unreviewed" &&
      order.terminal?.kind === "release" &&
      order.observed_settlement?.review_chronology === "unproven"
    ) {
      const result: UnreviewedPayment = {
        outcome: "released_unreviewed",
        child_order_id: childOrderId,
        order_digest: link.digest,
        principal_micro_usdc: order.terminal.amount_micro,
        settlement_tx: order.terminal.transaction_hash,
        ...disposition,
      };
      return this.commitOutcome(
        link,
        result,
        () => this.parent.applyUnreviewedRelease?.(request, result) === true,
      );
    }
    if (order.status === "refunded" && order.terminal?.kind === "refund") {
      const result: PeerRefund = {
        outcome: "refunded",
        child_order_id: childOrderId,
        order_digest: link.digest,
        principal_micro_usdc: order.terminal.amount_micro,
        settlement_tx: order.terminal.transaction_hash,
        ...disposition,
      };
      return this.commitOutcome(link, result, () =>
        this.parent.applyRefund(request, result),
      );
    }
    assert(
      order.status === "released" &&
        order.terminal?.kind === "release" &&
        order.job_id === childOrderId &&
        order.review?.decision === "accept" &&
        order.delivery &&
        order.review.order_digest === link.digest &&
        hash(order.review.delivery) === hash(order.delivery),
      "BULL_PEER_RETURN_PENDING",
      409,
    );
    const originalObservation = hash(order);
    const result: PeerReturn = {
      outcome: "returned",
      child_order_id: childOrderId,
      order_digest: link.digest,
      job_id: order.job_id,
      artifact_hash: order.delivery.artifact_hash,
      artifact_revision: order.delivery.revision,
      delivery_receipt_id: order.delivery.receipt_id,
      review_receipt_id: order.review.receipt_id,
      ...disposition,
      settlement_tx: order.terminal.transaction_hash,
    };
    assert(
      this.parent.canReceive(request, result) === true,
      "BULL_PEER_RETURN_DENIED",
      403,
    );
    const policy = request.selected_output_policy;
    let bytes: Uint8Array;
    if (policy) {
      assert(read.bounded, "BULL_PEER_BOUNDED_OUTPUT_REQUIRED", 409);
      const source = await read.bounded(structuredClone(request), structuredClone(result));
      bytes = await boundedPeerArtifact(source, policy.media_type, policy.max_bytes, () => {
        assert(this.parent.canReceive(request, result) === true, "BULL_PEER_RETURN_DENIED", 403);
      });
    } else {
      assert(read.legacy, "BULL_PEER_OUTPUT_POLICY_REQUIRED", 409);
      const selected = await read.legacy(structuredClone(request), structuredClone(result));
      bytes = snapshotBytes(selected);
    }
    assert(
      "sha256:" + bytesToHex(sha256(bytes)) === result.artifact_hash,
      "BULL_PEER_ARTIFACT_MISMATCH",
      409,
    );
    if (policy) result.artifact_media = videoEvidence(bytes);
    // Compare to the pre-read observation for every artifact, even when a
    // host reuses a mutable snapshot rather than returning a fresh object.
    const current = await readChild(childOrderId);
    assert(
      current && hash(current) === originalObservation,
      "BULL_PEER_ORIGINAL_REQUIRED", 409,
    );
    return this.commitOutcome(link, result, () =>
      this.parent.apply(request, result, bytes),
    );
  }
}
