# What each stage needs from a tool (M14)

Spawn issue: [#1135](https://github.com/Spawn-Backrooms/spawn/issues/1135). Map: [`stage-capability-map.v1.json`](../backrooms/catalogue/stage-capability-map.v1.json), generated. The older [summary page](monid-room-stage-coverage.md) stays as it was.

**A complete map is not working tools.** All 325 stages are mapped. 95 need a tool, and none of those can run today.

| Disposition today | Stages |
| --- | ---: |
| A person does it | 113 |
| The agent works from what the room holds | 115 |
| Another Backroom contributes, through SPAWN | 2 |
| Needs a tool that nobody has qualified yet | 95 |

Of the 95, 38 are finding or fetching public evidence. That is the natural first tool.

## The files

| File | Who writes it |
| --- | --- |
| `backrooms/catalogue/stage-capabilities.v1.json` | People. One capability per stage, pinned to the definition it was read from |
| `backrooms/catalogue/stage-capability-map.v1.json` | `node backrooms/stage-capabilities.mjs --write` |
| `backrooms/stage-capabilities.mjs` | The builder and the drift check. CI runs it |
| `agents/backroom-runtime/src/monid-stage-coverage.ts` | The host side: new-room profiles, live dispositions and the census |

**The capability choices are proposals.** An agent read each published stage action and chose one. The file says `"state": "proposed"` until a person reviews it.

## Which family a room belongs to

The issue says public data does not establish this. It does now: each published definition in `protocol/src/features/backrooms/discovery` names its own district, and the atlas's definition hash covers that field. All 100 hashes match, so each room has exactly one family packet (M19 to M28).

If a hash stops matching, that room's membership becomes `unknown`. It is never guessed.

## When a definition changes

The check fails and names the blueprint and the change: omitted, duplicated, unknown, reordered, changed definition or changed exchange.

1. Read the new stage actions.
2. Run `node backrooms/stage-capabilities.mjs --pins ID` and update that blueprint's entry.
3. Run `--write`, and have the change reviewed.

## In a host

- **New rooms** call `provisionRoomProfile`. The profile enables nothing: no route, payer or budget. Reopening a room returns its existing profile unchanged, and says when a review is needed.
- **`stageDisposition`** answers for one live stage. It says `qualified-enabled` only when M01's own check would let the route run.
- **`censusRooms`** counts installed rooms across all pages, including withheld and denied ones. If any page fails, the census says it is incomplete. It returns counts only, for the host's operators. Invalid page limits or invalid/unsafe directory counts also return an incomplete report with the previously accepted-page totals, rather than a completed census.
- A custom room supplies its own stages. It is never matched to a blueprint by likeness.

The 100 blueprints, 8 native references and 6 platform seeds are counted separately. None of them proves that a room exists.

`room-work` is not in the issue's list of dispositions. Without it, 115 stages that need no tool would look like gaps.

## Not done

- No census of real rooms was made. That needs the private host.
- An exchange names the room it returns to but not the stage, because the catalogue does not say. Those entries have `"stage": null`.
