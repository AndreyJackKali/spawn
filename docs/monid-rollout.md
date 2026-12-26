# Turning a room tool on and off (M18)

Spawn issue: [#1149](https://github.com/Spawn-Backrooms/spawn/issues/1149). Code: [`monid-rollout.ts`](../agents/backroom-runtime/src/monid-rollout.ts).

**Nothing is on.** No route is qualified, no family has been reviewed by a person and no host uses this yet.

## Opening a tool

`open()` takes named rooms, a highest total cost, an end date, what may be claimed and who answers for incidents.

| Step | Rooms | Proof needed ([journeys](monid-qualification.md)) |
| --- | --- | --- |
| `trial` | One | All ten on fixtures and on the mounted host |
| `pilot` | The named ones | The same, and at least one with the live provider |
| `wide` | The named ones | All ten at every level |

Each step follows the one before, on the same source and the same qualified route. A failed journey blocks every step. Every receipt names the exact route revision that ran (`monidRouteRevision`), and receipts of any other revision are refused. **Any change to a route, also a new review or new dates, needs its journeys run again.**

Every room needs a valid profile at its current definition. A tool that creates something lasting also needs its [resource contract](monid-persistent-resources.md).

Connect `allows()` as the store's `startsAllowed`. It is read inside the claim, so nothing can start past it. New runs stop by themselves when the date passes, the cost is used up, or the route changes. Cost counts the most each run could cost, not what was billed so far.

**Opening a step is not permission to spend.** Each run still needs its room's own permission, budget and approval.

## Rolling back

`drain()` stops new runs at once. Runs already paid for are still checked, read, billed and reviewed. A start whose answer was lost keeps its money held and is not repeated.

A lasting resource can still be released after a rollback, an end date or a used-up cost, because that ends a cost. It uses only the route revision that was last opened, and that one must still be qualified. So open the release route before the one that creates the resource. If the release route changes, open its new revision before anything can be released with it.

`standing()` lists what is still open, and every resource that is not released. `retire()` works only when that list is empty, and is for good. Keep the older code able to read its records until then.

## When something goes wrong

| What | Do |
| --- | --- |
| The provider changed the endpoint | New runs have stopped. Drain, inspect again, qualify again, start at `trial` |
| The provider retires it | Drain, finish what is open, retire |
| Quota used up | Nothing. The [queue](monid-operations.md) waits as long as the provider asked |
| The provider is slow or failing | Drain. Checks go on. Open again when it recovers |
| A wrong or unsafe result | Drain, tell the incident owner, reject the results |
| A key must change | Follow [change a credential](monid-operations.md#change-a-credential) |

## Adding something

- **A route:** inspect and register it ([adapter](monid-http-adapter.md)), show its bill and replay behaviour, map its output to a [result shape](monid-tool-profiles.md), run the ten journeys, then open a trial.
- **A stage or family:** add its capability to the [stage map](monid-stage-coverage-map.md), then its profile. CI fails until both are there.
- **A room:** give it a profile with `provisionRoomProfile`. A room without one cannot be in a step.

## The final report

`finalReport()` keeps five facts apart: stages described, rooms ready, live proof, work returned by other rooms, and accepted results. It lists every blocker, and `finished` is true only when there are none. It names no room, owner or cost.

## Not done

- Turning anything on. Each step is a person's decision, on the private host.
- A review of the ten families by people who know the field.
- Returned work from another Backroom ([#406](https://github.com/Spawn-Backrooms/spawn/issues/406)).
