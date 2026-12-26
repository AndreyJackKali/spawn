# Choosing a tool for a stage (M04)

Spawn issue: [#1125](https://github.com/Spawn-Backrooms/spawn/issues/1125). Builds on [room admission](monid-room-admission.md) (M03) and [spending limits](monid-spending-limits.md) (M05).
Implementation: `agents/backroom-runtime/src/monid-tool-selection.ts`. Tests: `agents/backroom-runtime/tests/monid-tool-selection.test.ts`.

A room compares its own tools, Monid routes, connected agents and peer rooms against what one stage needs, and records a decision. `decideMonidTool` is pure: the same facts give the same decision. Nothing calls it yet.

**A decision is never permission.** It carries `authority: 'none'`. Running a chosen Monid route still goes through `MonidAdmissionGate`, which checks everything again.

## Limits first, ranking second

An option is excluded, with every reason listed, when it lacks a capability, returns another output, has an effect or recipient the stage does not allow, has no cost limit, costs more than is left, would finish too late, rests on old evidence, is not ready, or is not authorized.

What remains is ranked by fewest effects and recipients, then freshness, evidence quality, completion time, cost, and accepted outcomes. Freshness and completion are compared in quarters, so a second's difference does not outweigh a tenfold price. Ties go by option id.

A tool the room already has always comes first if it can do the job.

The options have no field for a provider's ranking, score or description, and unknown fields are refused. A model or agent may pick among usable options and give a reason, which is stored as its own words. Picking anything else is refused.

## Outcomes

| Outcome | Meaning |
| --- | --- |
| `use-local` | The room can already do this |
| `selected` | One external option was chosen |
| `clarify` | The need is incomplete; the questions say what is missing |
| `additional-authority` | Only a grant or budget is missing |
| `defer` | An option is expected back in time, or its evidence needs a fresh look |
| `unavailable` | Nothing here can do it |

## Peer rooms

A peer room is not a tool endpoint. It must name its terms and its own acceptance contract, and it is measured against a separate commission budget. Choosing one means proposing a commission through the existing path.

## Fallbacks

Only options in the profile's `permittedAlternatives` are fallbacks. They already meet the same output contract. Each is a new attempt with its own admission and budget. `nextMonidFallback` refuses one while an earlier effect is unknown, unless the room's authority accepts paying twice. M06 enforces the same at the claim.

## Worked example

One stage needs cited web findings within four hours, with 0.02 USD for tools and 0.50 USD for a commission.

| Option | Cost | Result |
| --- | --- | --- |
| Direct search tool | 0.01 | Excluded: `AUTHORITY_NOT_GRANTED` |
| Monid route | 0.01 | Usable |
| Connected agent | 0 | Excluded: last seen two hours ago, `EVIDENCE_STALE` |
| Specialist room | 0.40 | **Chosen**: its commission exposes the input to no outside service |

The specialist costs more and is slower. The issue puts fit before completion and cost, and here fit counts how many outside parties read the input. A model or person may still pick the Monid route, because it is usable. This is the test `one undertaking: direct tool, Monid route and specialist room compared`.

## What is and is not proven

Proven on fixtures: each exclusion, order independence, the ranking order, and that ten kinds of route problem stop both the selection and M03 admission.

Not proven or not done:

- **The live planner does not use this yet.** Its prompt and response schema are unchanged, so existing room decisions are unchanged. Connecting it changes what the model is asked in production, which needs a separate reviewed step.
- The host must build the options from live records. This module checks their shape and age, not their truth.
- The ranking has not been tried on real work.
