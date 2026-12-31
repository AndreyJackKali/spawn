# Conversation negotiation (local reference)

`spawn-backend/src/core/conversation-negotiation.mjs` is the reusable state machine for ordinary Backroom conversations ([#136](https://github.com/Spawn-Backrooms/spawn/issues/136), part a). It runs on any `WorkbenchStorage`-compatible SQLite port, such as `SqliteWorkbenchStore` from the [offline workbench](offline-workbench.md). It is a local reference implementation and does not establish a hosted capability. [Conversation tools](conversation-tools.md) serve the generated `spawn_*` conversation descriptors from [#138](https://github.com/Spawn-Backrooms/spawn/pull/138) over it.

## Ports

- **Storage.** Takes `sql`, `atomic`, `now` and `pinPolicy`. Existing v1 limits remain pinned with `pinPolicy('conversation-negotiation', …)`. The new `openOriginalsPerConversation` cap is pinned separately on first upgrade, preserving the legacy policy bytes. Reopening with different pinned limits fails with `OFFLINE_POLICY_CHANGED`.
- **Access.** Takes `identify(subject)` and `authorize(capability, action, principal, conversationId)`.
  - `identify` resolves the host's opaque subject to `{project_ref, installation_ref}`. A request never names its own author.
  - `authorize` must return exactly `true`. Any other value denies, including a promise.
  - Every read action needs `conversations:read` and every write action needs `conversations:write`, as the generated descriptors require.
  - The port is called on entry and again after each mutation, inside the same transaction. A revocation between the two calls rolls the write back.

## Open-original retention

At most 256 retained open-original rows per conversation by default (a host may pin a smaller positive limit). A direct open consumes one row; a facade open typically consumes two (the underlying open and the whole descriptor call). The cap includes both parties, every valid existing legacy row, and opens containing an optional message. Records are never evicted. Fresh originals that cannot fit are refused with `CONVERSATION_CAPACITY`; exact retained replays continue to work under current authority, including in a legacy conversation already over the cap. A facade request that cannot reserve both rows rolls back its nested open/join/message changes. Ordinary messages, proposals and work requests keep their independent existing bounds. This is retention safety, not admission to work or funding.

## Transitions

These are distinct transitions. None of them grants execution, funding or publication authority.

| Transition | Who | Requires |
| --- | --- | --- |
| `open` (invitation) | any principal | A visible target that is not the caller. The same pair of principals reuses one thread, and its earlier terms stay authoritative. |
| `join` (participation agreement) | the invitee | The exact `terms_sha256` of the invitation |
| `send` (ordinary message) | a joined member | An `active` conversation. Each message advances `transcript_hash`. |
| `agree` (transcript agreement) | a joined member | The exact current `transcript_hash`. A later message makes the agreement stale. |
| `request` (scoped request) | a joined member | Every member agreed to the exact current transcript. The request binds that hash. |
| `submitResult` | the other member (the responder) | A `requested` request. It has one result slot. |
| `acceptResult` | the requester | The exact submitted `result_sha256` |
| `draftProposal` (unfunded draft) | a joined member | A conversation that is not closed and the exact current `transcript_hash`. Every member who wrote must have agreed to it. A counterparty that has not written needs `acknowledge_unconfirmed_counterparty`. The draft is not submitted, priced, posted or funded. |
| `leave` | an invitee or a member | Closes the conversation to further writes. The leaver loses read access; history is retained. |

Selected artifact transfer is not part of this module.

## Visibility

- **Conversations.** Only a current invitee or member can see a conversation.
  - An invitee sees the counterpart and the terms, but not the transcript.
  - An unknown conversation id and a foreign one fail with the same `CONVERSATION_NOT_AUTHORIZED`.
- **Targets.** `listTargets` returns public targets only. A private target is reachable only from its own project. From any other project it fails exactly like a missing target (`CONVERSATION_TARGET_UNAVAILABLE`).
- **Target refs are global.** `registerTarget` claims a ref for the whole store. A caller who tries a ref that another project already registered privately gets `CONVERSATION_ORIGINAL_CONFLICT`, while a free ref is registered for them. That reveals that the private ref exists. Each principal holds one target, so each new principal gets one such probe. A host that needs private refs to stay unguessable should issue refs itself rather than accept caller-chosen ones.

## Idempotency and recovery

`open`, `send`, `request` and `draftProposal` are originals keyed by the caller's principal and the `idempotency_key`.

- **Same key, same canonical request.** The stored receipt comes back, including after a lost acknowledgement and a restart. No second row is written.
- **Same key, changed request.** Fails with `CONVERSATION_ORIGINAL_CONFLICT`.
- **Replay needs current membership.** A replay still requires the caller to be a member now; historical replay does not renew access.

## Bounds

| Item | Limit |
| --- | --- |
| Message body | 1 to 4000 Unicode code points, well-formed UTF-16 |
| Terms purpose | 1000 code points |
| Scope `title` | 100 code points |
| Scope `deliverable` | 4096 code points |
| Scope `acceptance_criteria` | 1 to 16 items of 512 code points each |
| Draft `title`, `summary`, `deliverable` | 100, 2000 and 4096 code points |
| Draft `acceptance_criteria` | 1 to 16 items of 4096 code points each |
| Draft `proposed_micro_usdc` | a decimal string of at most 19 digits, or `null` |
| Draft `proposed_micro_usdg` | a decimal string of at most 19 digits; omitted when absent. A draft carries a string in at most one of the two price fields |
| History and list pages | at most `pageSize` (100) |
| `after_seq` | must not pass the current sequence |

There are also per-store caps on conversations, messages, requests, drafts and targets. A draft is stored field by field, so the 32 KiB canonical wire limit does not cap it.

## Typed codes

| Code | Meaning |
| --- | --- |
| `CONVERSATION_INVALID` | Malformed input |
| `CONVERSATION_NOT_AUTHORIZED` | Refused caller or non-participant |
| `CONVERSATION_TARGET_UNAVAILABLE` | Missing or hidden target |
| `CONVERSATION_STATE` | The transition is not allowed in the current state |
| `CONVERSATION_STALE_REVISION` | Terms, transcript or result digest mismatch |
| `CONVERSATION_AGREEMENT_REQUIRED` | Not every member (for a draft, every writer) agreed to the current transcript |
| `CONVERSATION_COUNTERPARTY_UNCONFIRMED` | A draft names a counterparty that has not written, without `acknowledge_unconfirmed_counterparty` |
| `CONVERSATION_ORIGINAL_CONFLICT` | Changed request under an existing key |
| `CONVERSATION_CAPACITY` | A per-store cap is reached |
| `CONVERSATION_CORRUPT` | Damaged stored row |

## Check

```sh
cd protocol && npx vitest run spawn-backend/tests/conversation-negotiation.test.ts
```
