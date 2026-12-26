# Final tool costs (M12)

Spawn issue: [#1130](https://github.com/Spawn-Backrooms/spawn/issues/1130). Builds on [spending limits](monid-spending-limits.md) (M05) and [run lifecycle](monid-run-lifecycle.md) (M07).
Implementation: `agents/backroom-runtime/src/monid-settlement.ts`, `readBill` in `monid-admission.ts`, and `adjust` in `monid-budget-ledger.ts`. Tests: `agents/backroom-runtime/tests/monid-settlement.test.ts`.

A hold ends only with what Monid itself reports. `MonidSettlementDesk.reconcile` reads the bill through the M03 gate, with the original's own account, tenant and run id, and settles the M05 ledger. That ledger stays the only place where limits and spending are counted. Nothing is mounted or enabled.

No method takes an amount from its caller. The room's opinion of the result plays no part, in either direction.

## When a cost is final

A finished run is not a receipt. Each route needs a reviewed **billing qualification** (`spawn.monid-billing-qualification.v1`) that says, for each ending, what the reported cost means:

| Rule | Meaning |
| --- | --- |
| `reported` | The cost shown is the charge. None shown means unknown |
| `reported-or-zero` | Also, none shown means nothing was charged |
| `unknown` | Nobody has shown what this ending costs |

It also says how long after the end a cost may still be provisional. The wait counts from when we first saw the end.

Otherwise the hold stays, with its reason: `billing-not-qualified`, `endpoint-mismatch`, `still-running`, `provisional`, `cost-absent`, `cost-unreadable`, `final-cost-unknown`, `ending-changed` or `read-failed`. A charge already made stands when its billing rule expires: reading the same bill again changes nothing, and a different bill opens the item again. `openObligations()` lists all of them, plus overruns, open disputes and starts whose answer was lost.

Costs are exact to one micro-USD. A finer one is refused, never rounded.

## After the charge

- The first charge is never rewritten. A later, different bill becomes a **correction** beside it.
- A **refund** comes from the provider's account records and must match the account, tenant and run. The caller only names it.
- If a bill falls after a refund, or a refund appears after a bill fell, it may be the same money. It is not taken off twice; the item is flagged instead. This can overstate the cost until someone looks.
- A **dispute** is a note. It moves no money.
- A bill above the hold is recorded in full.

## Comparing with the provider's account

`compareAccount` lists, run by run, charges we do not know, amounts that differ, and holds still open. It also lists which budgets each charge counted against. An inclusive child commission counts in the child only:

| Budget | Spent |
| --- | --- |
| Child room (price already covers its tools) | 0.01 USD |
| Parent room | 0 |
| Undertaking | 0 |

A charge with no matching start is how a lost answer shows up. It is reported, not settled automatically.

`compareAccount` covers every owner on the account, so it is for operators only.

## Not proven or not done

- **No route has a billing qualification**, so nothing would settle today. Each needs Monid's billing terms and at least one billed run for every ending it claims.
- Monid's API reference (checked on 2026-12-22) lists runs with `GET /v1/runs`, but has no read for refunds and says usage leaves them out. The refund port may answer `null`.
- The same reference says a timed-out run is not charged and most stopped runs are not. A stopped run can also end as `COMPLETED` with a charge. Until a live run shows it, only the provider's bill settles any of them.
- M02 reads a cost only from `COMPLETED`. `readBill` reads it for every ending from the same checked reply.
- Settling needs the reader's `accounting` access. The scheduler that calls `reconcile` belongs to M13.
- No commercial payout is touched.
