# Resources that outlive a task (M11)

Spawn issue: [#1133](https://github.com/Spawn-Backrooms/spawn/issues/1133). Code: [`monid-resources.ts`](../agents/backroom-runtime/src/monid-resources.ts).

Some tools create something that stays, such as a phone number, an inbox or a machine. It keeps existing, and can keep costing money, after the task ends.

**No such tool can run today.** Nobody has reviewed how any provider's resources behave, so every one is refused with `MONID_RESOURCE_CONTRACT_MISSING`. Ordinary searches are not affected.

## How it stays safe

| Rule | How |
| --- | --- |
| A crash cannot lose a resource | The record is written in the same transaction that lets the request leave |
| The provider's name for it is kept | It is stored in the transaction that records how the run ended |
| Nothing renews by itself | Each renewal needs an owner's grant with an end date, a count and a price limit |
| Endless charges cannot start | Only prepaid periods qualify. A resource that renews automatically is refused |
| A release is not assumed | It counts only when the run's output or the provider's records prove it |
| Costs are never erased | Each cost stays on its own original, settled by M12 |

## The contract a reviewer fills in

One `spawn.monid-resource-contract.v1` per kind of resource. It names the endpoints that create, renew, release and use it, the prepaid period, what proves a release, and **what cannot be undone, in plain words**. It also sets what happens when:

| Event | Choices |
| --- | --- |
| The task is completed | keep, or release |
| The room is closed | release |
| The room's permission is revoked | keep without renewing, or release |
| The room gets a new owner | hand over or release, or release |

These events release nothing themselves. They end renewal and give the operator a duty with a deadline. The duty survives the room, its owner and its credentials.

## States

`provisioning` → `active` → `releasing` → `released`. Also:

- `unidentified`: the run ended without naming a resource. One may exist.
- `expired`: the paid time ran out. The provider has not confirmed that it is gone.
- `release-unconfirmed`: a release was asked for and nobody knows if it worked.
- `not-created`: provably nothing was made.

`verify` settles the unclear ones by asking the provider's own account records. It never takes a person's word.

## What a host must connect

1. Pass one `MonidResourceDesk` to the gate (`resources`), the original store (`resources`) and the run store (`onEnded`). **All three share one database.**
2. Answer `authorize` from live room data. For `verify`, allow only the owner or the operator role.
3. Call `roomEvent` in the transaction that completes a task, closes a room, revokes a grant or changes an owner.
4. Show `obligations()` to the operator, and `ofRoom()` to the room.
5. Provide `disposition` if the provider has account records. Without it, unclear cases stay open.

## Not proven

- No provider's resource endpoints were read or called. The tests use an invented phone-number service.
- Monid's documentation could not be reached from here, so whether it offers resource listings is unknown.
- An endpoint that acts on a resource but is missing from the contract's `uses` list is not recognised as one. The reviewer must list them all.
