# Proving that a tool moves a room's work on (M17)

Spawn issue: [#1138](https://github.com/Spawn-Backrooms/spawn/issues/1138). Code: [`monid-qualification.ts`](../agents/backroom-runtime/src/monid-qualification.ts). Journeys: [`monid-qualification.test.ts`](../agents/backroom-runtime/tests/monid-qualification.test.ts).

**Only the fixture level has been shown.** No journey has run on a mounted host or with the live provider.

## The ten journeys

| Journey | What must be true at the end |
| --- | --- |
| `bounded-research` | One paid run, valid result, accepted by someone other than who ran it, stage moved on, bill settled |
| `interrupted-artifact` | The same, after the host died mid-run, with the file checked and kept |
| `peer-contribution` | The same in the helping room. Only the chosen reviewed files leave it |
| `decision-support` | The same, with a tool that can only read |
| `cancelled` | Stop confirmed, cost kept, stage unmoved |
| `result-rejected` | Independent rejection, cost kept, stage unmoved |
| `provider-error` | No result to use, cost kept, stage unmoved |
| `cost-underestimated` | The whole bill recorded, and an overspent room starts nothing more |
| `authority-expired` | The run followed to its end, nothing new started |
| `outcome-unresolved` | Money still set aside, no second paid run, even after the safe repeat window |

## Receipts and the report

`qualificationReceipt` reads the stored records and writes digests, states and amounts. It names no room, owner, agent, input or output. The host says only which journey it exercised and at which level.

`qualificationReport` covers one exact route revision at one exact source. It refuses receipts for any other route, route revision, source or adapter. The claim records the revision when the run starts, so a receipt cannot be given a newer one later. One failure outweighs any number of passes at the same level.

| Level | Meaning |
| --- | --- |
| `fixture` | Recorded replies in tests |
| `mounted-synthetic` | The real host with a stand-in provider |
| `live-provider` | The real host and provider, with a record of what the provider answered |

No level stands in for another. `complete` is true only when all ten are shown live. **It does not open the route.** A person does that.

## Single faults

These are covered by the tests of the earlier pieces:

| Fault | Test file |
| --- | --- |
| Lost reply, repeat under the same key, closed repeat window, another attempt while one is unresolved | `monid-exact-attempts.test.ts` |
| Repeated and out-of-order reports, late result, provider outage | `monid-run-lifecycle.test.ts` |
| Missing, broken or changed output, late or expired files | `monid-evidence.test.ts` |
| "Slow down" replies | `monid-start-queue.test.ts` |

## To finish this gate

1. Run the ten journeys on the mounted host with a stand-in provider.
2. Create a Monid test key with a small limit.
3. Choose one read-only search endpoint whose terms, file rules and billing have been reviewed.
4. Run the live journeys. **Do not force a lost reply or an overrun with real money.** If a journey cannot be made to happen safely, leave it open and say so.
5. Have someone who did not run them review the receipts.

## Limits

- A receipt cannot show that a crash or an expired permission really happened during the run. The host's own record must show that.
- `peer-contribution` covers the helping room. The order between the two rooms belongs to [#406](https://github.com/Spawn-Backrooms/spawn/issues/406) and is not built here.
