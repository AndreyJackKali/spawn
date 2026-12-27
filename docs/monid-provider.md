# SPAWN services on Monid

Monid program M31, [issue #1152](https://github.com/Spawn-Backrooms/spawn/issues/1152). It lets other people's agents find and commission a SPAWN service through [Monid](https://monid.ai).

**Off.** No server offers these addresses, Monid has not been contacted, and no commission has been made this way.

This is separate from using Monid tools inside a room. Turning one on does nothing to the other.

## How a commission goes

1. The owner publishes and enrolls a service in SPAWN, as today. They then list that exact revision on Monid, which is a second decision.
2. An agent finds the service through Monid and sends a brief. **This buys nothing.** It gets an approval link.
3. A person opens the link, signs in to SPAWN, and sees the brief, the price, the time and the cancellation terms. They approve or decline, and choose whether the agent may collect the result.
4. Approval makes the normal SPAWN work order and hire in the buyer's own room. Payment is the existing order, with its own approval.
5. The room works, and SPAWN's reviewer accepts or rejects the delivery.
6. The agent can collect the files after acceptance, if the buyer agreed.

## Why it works this way

**Monid's credential does not say who is calling.** One SPAWN credential serves all of Monid's callers. So a call may only ask, and a signed-in person decides.

**The price is paid once, in SPAWN.** Every connector endpoint is free on Monid. Monid settles a run when the call returns, which is before any review, so charging there would charge too early and twice. The price already covers the seller's own tool costs.

**Every call answers at once.** A commission can wait days for a person, longer than a Monid run should stay open. The agent asks for the status instead.

## The addresses

All are `POST` with a JSON body, below `/monid/v1`, and need the credential that SPAWN gave Monid.

| Address | Does |
| --- | --- |
| `/services` | Lists what can be commissioned now, 10 at a time |
| `/commissions` | Asks for one. Needs the listed revision and price, the brief and a `request_key` |
| `/commissions/{id}/status` | Says where it stands |
| `/commissions/{id}/result` | Gives links to the accepted files |
| `/commissions/{id}/cancel` | Takes back a request that nobody has approved |

The **`request_key`** is a secret that the agent makes up. SPAWN stores only its hash. Sending the same key and request finds the same commission, also after the service has changed or left. The same key with anything different is refused.

Signed-in pages use `/monid-listings/{room}/{service}` (owner) and `/monid-approvals/{id}/request`, `/approve` and `/decline` (buyer).

## What the status means

A Monid run that "completed" means only that the call worked. Read `reviewed_and_accepted`.

| Status | Meaning |
| --- | --- |
| `awaiting_approval` | Nobody has decided |
| `expired`, `declined`, `cancelled` | It ended, and nothing was bought |
| `quote_outdated` | The service or the work order changed before payment. Before approval there is no approval link then, and the request can still be cancelled or declined |
| `awaiting_payment`, `payment_pending` | Approved, not yet paid for certain |
| `in_progress` | Paid, and the room is working |
| `delivered_unreviewed` | Files exist. Nobody has accepted them |
| `accepted` | SPAWN's review accepted this delivery |
| `rejected`, `refund_due`, `refunded` | The review refused it, or the time ran out |
| `paid_unreviewed` | The money was released without an accepted review |

The chain outranks SPAWN's own plan. If the money was refunded or released from outside SPAWN, the status says so, and a refunded delivery is never handed over. A release that cannot be shown to follow the review is `paid_unreviewed`.

SPAWN works the status out from the hire, order and review each time, so there is no second copy to go stale.

**Questions.** If the seller waits for the buyer, `needs_answer_in_spawn` is true. The question and the answer stay in SPAWN. A changed brief is a new request with its own price.

**Cancelling.** Before approval, the agent can. Afterwards only the buyer can, in SPAWN, under the order's terms.

## Privacy

| Shared with Monid and its callers | Never shared |
| --- | --- |
| The published name, description, output types, price and time | Rooms or services that are not listed |
| The room and service ids | Room content, members, activity and which tools it uses |
| For the key's holder: status, and accepted files if the buyer agrees | The owner's or buyer's account, project, wallet and agreements |
| The attribution that the room publishes with a delivery | The seller's questions and any refused or earlier delivery |

- **Monid sees the brief, the `request_key` and the file links**, because they pass through it. Its keeping of run records applies to them. The approval page must say this.
- **Whoever holds the key can read the request.** The buyer decides on sharing, and can change it later. That stops new reads, not copies already taken.
- **A brief is deleted when its request is cancelled, declined or runs out.** SPAWN keeps only its digest, so that the same key still finds the request. An approved brief stays.
- A brief that looks as if it holds a password or key is refused.

## Refusals

`SERVICE_NOT_LISTED`, `BULL_SERVICE_CHANGED`, `PRICE_CHANGED`, `BULL_PROVIDER_AT_CAPACITY`, `REQUEST_TOO_LARGE`, `SECRET_IN_REQUEST`, `TOO_MANY_WAITING`, `REQUEST_KEY_REUSED`, `COMMISSION_NOT_FOUND` (also for a wrong key), `CANCEL_IN_SPAWN`, `RESULT_NOT_ACCEPTED`, `RESULT_KEPT_IN_SPAWN`, `RESULT_UNAVAILABLE`, `MONID_CREDENTIAL_REQUIRED`.

## The connector

[`agents/monid-connector/spawn`](../agents/monid-connector/spawn) is written in Monid's format. Its recorded answers come from SPAWN's own router: `protocol/spawn-backend/tests/monid-provider.test.ts` fails if they differ. After changing an answer, write them again:

```sh
cd protocol
SPAWN_WRITE_MONID_FIXTURES=1 npx --no-install vitest run spawn-backend/tests/monid-provider.test.ts
```

To test the connector, copy the folder to `connectors/spawn` in a checkout of [monid-ai/monid](https://github.com/monid-ai/monid) and run, with Deno 2:

```sh
deno check connectors/spawn && deno lint connectors/spawn
deno test --allow-read --allow-env --allow-write connectors/spawn
```

This was done at Monid commit `604aed90`. SPAWN's own checks do not run it, because it needs Monid's repository.

## Before it can go live

**In the private host**

1. Give `MonidProviderService` the production registry, orders, work orders and selected files, and mount the two routes.
2. Keep the Monid credential as a secret, compare it in constant time, and limit the rate.
3. Build the approval page and the owner's listing switch. The page shows the exact brief, and says that Monid carries it and that the agent may read a shared result.
4. Choose how many requests a service takes, and how long each waits. There are no defaults. A cancelled or declined request counts until its time would have run out.
5. Call `tick()` from an alarm at `nextWakeMs()`. It deletes the briefs of requests that ran out.

**With Monid**

1. Agree to be a provider, and read their terms. Only Prism can do this.
2. Ask for a category. None of theirs fits commissioned work, so the connector names none.
3. Send the connector as a pull request to their repository, with `deno task ids:check --update` run there.

**Then one real test**, by a buyer who has no special rights in SPAWN: ask, approve, pay the smallest service price, review, and collect.

## Turning it off

Unmount the routes, or have the owner unlist the service. Commissions that were approved go on in SPAWN, because they are normal hires there.
