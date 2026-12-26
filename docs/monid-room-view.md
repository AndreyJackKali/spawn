# What a room shows about its tools (M15)

Spawn issue: [#1136](https://github.com/Spawn-Backrooms/spawn/issues/1136). Contract: [`monid-room-view.ts`](../agents/backroom-runtime/src/monid-room-view.ts). Example component: [`examples/room-tool-view`](../examples/room-tool-view/README.md).

`roomToolView(facts)` turns what the host knows about one stage into what a person or agent is shown. It keeps nothing, so opening the page again shows the same operation.

**It is not in the live room yet.** The live screens are in the private repo.

## The rules it keeps

- **Three facts stay apart:** whether the tool finished, whether the room accepted the result, and what was charged.
- **Four amounts stay apart:** the most it can cost, what is set aside, what the provider says, and the final charge. A missing amount is never shown as zero.
- **"We do not know" stays that way** until the original is found. There is no button to start it again.
- **An outdated result is history.** It cannot be reviewed or used for the current stage.
- **A switched-off button says why.**
- **Each action names the exact stage revision and operation it is for.** The host must check that again. A button being shown is never permission.
- **An existing grant is stated, not asked for again.**

Codes and digests appear only in the closed "Record details" part.

## What the host supplies

| Field | From |
| --- | --- |
| `options`, `operation` | `MonidRoomTools.handle` |
| `queue` | `MonidStartQueue.find` |
| `stage.disposition` | `stageDisposition` |
| `recovery` | `MonidOperations.refresh` |
| `viewer` | the host's own permission check for this person, now |
| `tool`, `payer`, `grant` | the host's own words for them |
| `reportedMinor` | the settlement record |

## Putting it in the live room

1. Keep the room's current navigation, mobile drawer, Agent Connect icon, green colours and focus styles. Use the example for structure and wording, not for its colours.
2. Build `viewer` on the server for each request.
3. Send each action's `about` back with it, and refuse a stale one.
4. Take before and after pictures on a desktop and a phone.
