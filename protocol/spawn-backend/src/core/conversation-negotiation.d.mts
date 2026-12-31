import type { Digest } from './research-exchange.mjs';
import type { WorkbenchStorage } from './offline-conversation.mjs';

export const NEGOTIATION_VERSION: 'spawn.conversation-negotiation.v1';
/** Resolved by the installed host from its own authentication, never from a request field. */
export type Principal = {project_ref: string; installation_ref: string};
export type ConversationCapability = 'conversations:read' | 'conversations:write';
export type NegotiationAction =
  | 'register_target' | 'list_targets' | 'open' | 'join' | 'send' | 'agree' | 'request' | 'draft_proposal'
  | 'submit_result' | 'accept_result' | 'leave' | 'list_conversations' | 'read' | 'request_status';
/** Trusted synchronous host port. `authorize` must return exactly `true`; anything else, including a promise, denies. */
export interface NegotiationAccess<Subject> {
  identify(subject: Subject): Principal | null;
  authorize(capability: ConversationCapability, action: NegotiationAction, principal: Principal, conversationId: string | null): boolean;
}
export type NegotiationLimits = {conversations?: number; messagesPerConversation?: number; requestsPerConversation?: number; draftsPerConversation?: number; targets?: number; pageSize?: number; openOriginalsPerConversation?: number};
export type NegotiationStorage = Pick<WorkbenchStorage, 'sql' | 'atomic' | 'now' | 'pinPolicy'> & {readonly scope?: WorkbenchStorage['scope']};
export type ParticipationTerms = {purpose: string};
export type TargetRegistration = {target_ref: string; visibility: 'public' | 'private'; label: string};
export type ConversationTarget = TargetRegistration & {principal: Principal};
export type ConversationSummary = {
  conversation_id: string; state: 'invited' | 'active' | 'closed'; membership: 'invited' | 'joined';
  counterpart: Principal; terms: ParticipationTerms; terms_sha256: Digest;
  /** Present only for a joined member. */
  transcript_hash?: Digest; messages?: number;
};
export type MessageReceipt = {conversation_id: string; message_id: string; seq: number; transcript_hash: Digest};
export type ConversationMessage = {seq: number; message_id: string; author: Principal; body: string; transcript_hash: Digest};
export type ConversationPage = ConversationSummary & {agreed: Principal[]; items: ConversationMessage[]; next_after_seq: number | null};
export type WorkScope = {title: string; deliverable: string; acceptance_criteria: string[]};
export type ScopedRequestReceipt = {request_id: string; conversation_id: string; agreed_transcript: Digest; scope_sha256: Digest};
export type ScopedRequestState = 'requested' | 'submitted' | 'accepted';
export type ScopedRequestStatus = {request_id: string; state: ScopedRequestState; requester: Principal; responder: Principal; scope: WorkScope; scope_sha256: Digest; result: string | null; result_sha256: Digest | null};
export type ResultReceipt = {request_id: string; state: ScopedRequestState; result_sha256: Digest};
export type ProposalDraft = {title: string; summary: string; deliverable: string; acceptance_criteria: string[]; proposed_micro_usdc?: string | null; proposed_micro_usdg?: string};
export type ProposalDraftReceipt = {draft_id: string; conversation_id: string; transcript_hash: Digest; proposal_sha256: Digest; unconfirmed_counterparty: boolean; state: 'draft'};
export function principalKey(principal: Principal): string;
export function termsDigest(conversationId: string, terms: ParticipationTerms): Digest;
export class ConversationNegotiation<Subject> {
  constructor(store: NegotiationStorage, access: NegotiationAccess<Subject>, limits?: NegotiationLimits);
  readonly limits: Readonly<Required<NegotiationLimits>>;
  registerTarget(raw: TargetRegistration, subject: Subject): ConversationTarget;
  listTargets(subject: Subject, page?: {after?: string; limit?: number}): {targets: {target_ref: string; label: string}[]; next: string | null};
  open(raw: {idempotency_key: string; target_ref: string; terms: ParticipationTerms}, subject: Subject): {conversation_id: string; terms_sha256: Digest};
  join(conversationId: string, termsSha256: Digest, subject: Subject): ConversationSummary;
  leave(conversationId: string, subject: Subject): {conversation_id: string; state: 'closed'};
  send(raw: {conversation_id: string; idempotency_key: string; body: string}, subject: Subject, scope?: 'send' | 'open_message'): MessageReceipt;
  read(conversationId: string, page: {after_seq?: number; limit?: number} | null | undefined, subject: Subject): ConversationPage;
  listConversations(subject: Subject, page?: {after?: string; limit?: number}): {items: ConversationSummary[]; next: string | null};
  agree(conversationId: string, transcriptHash: Digest, subject: Subject): {conversation_id: string; transcript_hash: Digest; agreed: boolean};
  request(raw: {conversation_id: string; idempotency_key: string; transcript_hash: Digest; scope: WorkScope}, subject: Subject): ScopedRequestReceipt;
  draftProposal(raw: {conversation_id: string; idempotency_key: string; transcript_hash: Digest; acknowledge_unconfirmed_counterparty?: boolean; proposal: ProposalDraft}, subject: Subject): ProposalDraftReceipt;
  requestStatus(requestId: string, subject: Subject): ScopedRequestStatus;
  submitResult(requestId: string, result: string, subject: Subject): ResultReceipt;
  acceptResult(requestId: string, resultSha256: Digest, subject: Subject): ResultReceipt;
}
