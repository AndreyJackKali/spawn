# Paying Monid per run with x402 (M30)

Spawn issue: [#1151](https://github.com/Spawn-Backrooms/spawn/issues/1151). Code: [`monid-x402.ts`](../agents/backroom-runtime/src/monid-x402.ts). Optional: the account route works the same without it.

**Not connected to anything.** No payment has been made and no real challenge has been read. This is a separate path from SPAWN's Bull payments and shares no code with them.

## What it can be used for

| | |
| --- | --- |
| Networks | Base (`eip155:8453`) and Monad (`eip155:143`), USDC only |
| Price | One fixed payment, at least $0.01 |
| Tools | Only endpoints a person has reviewed for x402, with the recipient's address |
| Not offered | Metered tools, lasting tools such as rented numbers, stopping a run |
| Finding and inspecting tools | Still needs a Monid API key |

Monid has no tenants on x402. Rooms are kept apart by our own records of who started which run.

## One run

1. The room must allow `x402.monid.ai` and the tool's provider, and the disclosure review must cover both. The input goes there, not to `api.monid.ai`.
2. The gate claims the original, as for any run.
3. We ask Monid without paying. It answers with a challenge.
4. The challenge must match the reviewed network, asset, recipient and address, and cost no more than was approved. Otherwise nothing is signed.
5. The terms are stored. SPAWN's payment authority is asked to sign exactly those terms, by name.
6. The signed proof is stored, then sent.

A proof lasts as long as Monid asks for, and at most ten minutes. The chain accepts its number once.

## When something goes wrong

| What | Then |
| --- | --- |
| Crash before the proof left | Nothing was paid. The same terms may be signed again until they run out |
| Answer lost | The same proof is sent again. Never a second one |
| The run's ID is known, but not its state | That run is read. The proof is not sent again |
| Monid refuses after the proof left, with any status | Not believed. The run stays unknown and its money held. If the refusal names a run, its ID is kept |
| Proof ran out, and the chain shows it unused | `unpaid`. The held money is released. The run stays unknown, because the tool may still have run |
| Chain shows it used, but no run came back | `paid`. The money stays held, and `unfinished()` lists it for a person to take up with Monid |

## Receipts

`receipt()` puts the payment and the tool's bill side by side for the same original: `open`, `agrees` or `differs`. Only the chain can show `paid`. M12 still settles the bill.

## Reading a run

Only the wallet that paid can read a run. It signs in for that one run address. A sign-in for another place or time is refused. A read never pays.

## The host supplies

- `authority`: SPAWN's existing payment authority. It must sign once per `paymentRef`, and check the terms itself. This package holds no key and never asks it to sign bytes from Monid.
- `chain`: whether the token contract shows the number used, read at a final block.
- `send`: to `x402.monid.ai` only, with no redirects.
- `routes`: the reviewed endpoints.

A stored proof can only pay the reviewed recipient the approved amount, but keep the table private.

## Before it could be used

1. Read one unpaid challenge for the chosen endpoint. This costs nothing, and gives the recipient's address to review.
2. Give the payment authority a wallet with a small amount of USDC. Monid's guide also asks for the network's own coin for gas.
3. Make one approved run. The least it can cost is $0.01.

## Not known

- Whether Monid returns the first run when the same proof is sent again. If it does not, the run stays unknown.
- Whether `idempotency-key` works on x402. We send it and do not rely on it.
- What a timed-out run does on the chain. Monid says it is not billed.
