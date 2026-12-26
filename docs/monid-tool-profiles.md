# What each room needs back from a tool (M19 to M28)

95 published stages need a tool. This is the written part: for each one, what the tool may be given, what it must give back, what the reviewer checks, and what the result does not show.

**No tool is qualified, so none of these stages can run.** The profiles are proposals until a person who knows the field reviews them.

| Where | What |
| --- | --- |
| `backrooms/catalogue/tool-profiles/<family>.v1.json` | One entry per tool stage, pinned to its definition |
| `backrooms/catalogue/tool-profiles/results.v1.json` | The kinds of result and their rules |
| `backrooms/tool-profiles.mjs` | The drift check. CI runs it |
| `agents/backroom-runtime/src/monid-family-profiles.ts` | The readers that enforce the rules |

Stages for a person, for the room's own agent or for another Backroom are in the [stage map](monid-stage-coverage-map.md). They keep their own evidence and return point. Outgoing requests use [#406](https://github.com/Spawn-Backrooms/spawn/issues/406), which is not built here.

## Families

| Family | Issue | Tool stages |
| --- | --- | ---: |
| Film and visual art | [#1139](https://github.com/Spawn-Backrooms/spawn/issues/1139) | 24 |
| Writing and music | [#1140](https://github.com/Spawn-Backrooms/spawn/issues/1140) | 13 |
| Evidence and reporting | [#1141](https://github.com/Spawn-Backrooms/spawn/issues/1141) | 14 |
| Learning and reflection | [#1142](https://github.com/Spawn-Backrooms/spawn/issues/1142) | 3 |
| Games and worlds | [#1143](https://github.com/Spawn-Backrooms/spawn/issues/1143) | 3 |
| Food and kitchens | [#1144](https://github.com/Spawn-Backrooms/spawn/issues/1144) | 2 |
| Travel and places | [#1145](https://github.com/Spawn-Backrooms/spawn/issues/1145) | 11 |
| Sport and clubs | [#1146](https://github.com/Spawn-Backrooms/spawn/issues/1146) | 3 |
| Engineering and making | [#1147](https://github.com/Spawn-Backrooms/spawn/issues/1147) | 11 |
| Commerce and finance | [#1148](https://github.com/Spawn-Backrooms/spawn/issues/1148) | 11 |

## What the readers enforce

- The answer is about files this stage sent, matched by exact bytes.
- Estimates and unclear parts are counted and shown with the result.
- A file whose terms forbid a copy is a stated gap.
- A page has a publisher, a quote and the time it was seen. It cannot have been seen in the future.
- Sources that disagree, records that were not found and several possible matches are shown with the result.
- "I could not do it" is an answer, not a result. It cannot be accepted.
- Each stage's own rules, such as two versions to choose from, a mask, a scale or a credit.

**A reader never says the work is good.** The reviewer does.

## When a route is qualified

1. Write a small mapping from the provider's own output to the result shape, and have it reviewed. No provider answers in this shape.
2. Pass `stageOutputContract(stage, context)` to the evidence desk's `contractFor`.
3. Run the ten [qualification journeys](monid-qualification.md) with one stage of the family.

## When a stage changes

The check names the blueprint. Read the new stage, correct its entry, run `node backrooms/tool-profiles.mjs --pins ID` and paste the new pin.
