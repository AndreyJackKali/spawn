# Running room tools: queue, recovery and switches (M13)

Spawn issue: [#1134](https://github.com/Spawn-Backrooms/spawn/issues/1134). Code: [`monid-start-queue.ts`](../agents/backroom-runtime/src/monid-start-queue.ts) and [`monid-operations.ts`](../agents/backroom-runtime/src/monid-operations.ts).

Nothing here is connected to a live host, and no limit has a default. Set limits from what a route is seen to do.

## Who starts next

Owners take turns, then each owner's rooms, then first come first served. Limits apply per account, provider, owner and room. A start that crashes is asked for again and finds the same paid run.

An entry belongs to one stage revision, so the next revision of a stage can ask for the same thing again. If the stage moves on before an entry starts, it is refused with `ROOM_STAGE_CHANGED`.

How a failed start ends depends on what the store shows, not on the error. With a stored original, it is `started`. Without one, nothing was sent, so it is `refused` with its reason, or tried again when only the host was unavailable. `stuck` is left for a worker that never answered.

A lost start keeps its place while it can still be repeated safely. After that it becomes `lost`: the place is free, the money stays held, and it stays in the register below.

When the provider says "slow down", that account pauses for as long as it asked, up to one hour. Retries spread out and stop after a set number of tries.

**Checking existing runs does not go through this queue.** It goes on during an outage or a stop. Set `startsPerWindow` below the provider's quota to leave room for it.

Measured on fixtures with a made-up clock: one room queued 1,000 starts, then 20 other rooms queued 5 each. Every other room got its first start within 5 seconds and its last within 70. The noisy room finished after 1,340. Each start was sent once, and the slowest pass took about 10 ms.

## Stop new starts

`MonidStartControls.set` works for one route, one account or everything.

| State | New starts | Runs already started |
| --- | --- | --- |
| `open` | yes | go on |
| `draining` | only to release a lasting resource | can still be checked, read, stopped and settled |
| `retired` | none at all, for good | the same |

The original store asks this inside the claim, so no way in can miss it. A lost start is not repeated either, because a repeat might be the first real start.

A release goes through a drain because it ends a cost. The claim checks that it really is a release. Queue it with `release: true`. Release everything before retiring its route or account: `dependsOn` shows what is left.

## The recovery register

`refresh()` lists everything unresolved. Each item has a reason, a role, an action and a deadline. `escalations()` reports each new level once, and stops at level 3.

| Item | What to do |
| --- | --- |
| `lost-start`, recover | Call `gate.recover(originalId)`. It repeats the same request under the same key |
| `lost-start`, look in the provider's records | The safe window has closed. **Do not start it again.** Use `compareAccount` to see if it ran |
| `run-overdue` | Call `runs.recheck(originalId)`, then let the driver check it |
| `unsettled-cost` | Call `settlement.reconcile`. Only the provider's bill can settle it |
| `lost-file` | The reviewer judges the result without the file, or rejects it |
| `output-changed` | The provider's output no longer fits our contract, or no contract could take it (`RESULT_NOT_TAKEN`). Drain the route and review the contract. Then call `tools.collectAgain(originalId)` for a result that was not taken |
| `resource` | See [resources](monid-persistent-resources.md) |
| `start-stuck` | Look for its original in the stage. If there is none, nothing was sent |

## Change a credential

1. Drain the account.
2. Call `dependsOn({ credentialRef })`. It lists what still needs the old key, and why. A phone number or other lasting resource is listed until it is released, even when nothing about it is due.
3. Finish those items, or point the same reference at the new key in the host's store.
4. When the list is empty, remove the old key.
5. Open the account.

Use the same list with `routeId` before retiring a route. A route that releases a resource is needed even if it has never run, so the host supplies `endpointOf(routeId)`. A route it cannot name counts as needed by every resource.

## What a room cost

`report()` keeps the provider's final charges, held money and the host's own costs apart. Costs the host did not measure show as unknown, not zero. **There is no total until every part is final.**

`trace()` follows one operation by its ids, without inputs, outputs, file names or credentials. `publicCounts()` holds counts only, and nothing at all when few rooms are active.

## Not done

- Release limits for a real route. They need observed behaviour from a live provider.
- The alarm, storage and screens in the private host.
