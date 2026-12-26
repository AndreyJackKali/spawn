# Room tools and the native runtime (M09)

Spawn issue: [#1131](https://github.com/Spawn-Backrooms/spawn/issues/1131). Joins [admission](monid-room-admission.md), [spending](monid-spending-limits.md), [attempts](monid-exact-attempts.md), [runs](monid-run-lifecycle.md), [choice](monid-tool-selection.md), [evidence](monid-evidence-review.md) and [settlement](monid-settlement.md).
Implementation: `agents/backroom-runtime/src/monid-room-tools.ts`, `native-external-tools.ts` and `agents/backroom.ts`. Tests: `tests/monid-room-tools.test.ts`, `tests/backroom-external-tools.test.ts` and two scenarios in `tests/workerd.mjs`.

`MonidRoomTools` is the one way an agent uses a tool in a room. Native agents use it here; connected agents use the same service in [M10](monid-connected-tools.md). **No production host mounts it, and no room has a tool enabled.**

## What the agent can ask

| Tool | Does |
| --- | --- |
| `native_external_options_v1` | Lists this stage's options, their cost limit and why others are excluded. Free |
| `native_external_run_v1` | Runs one usable option with exact input and a reason |
| `native_external_read_v1` | Reads a run's status, cost and result |
| `native_external_stop_v1` | Asks for a run to stop |

The agent picks an option and its input. Who it is, its stage and its budget come from the host. There is no tool for accepting a result.

A grant that already covers a run needs no further approval. A changed scope, payer or authority is refused by M03 and needs a new decision.

## One request, one run

An operation is named by its room, stage, revisions, option and exact input. So the same request always finds the same run: repeated, at the same time, after a restart, or from a replacement agent, native or connected. The issue asks for this because a tool-call id changes when an agent is replaced.

A different input is a different run, inside the same stage budget. While an earlier run may still have been paid for, a different one waits (M06).

A long run does not block the agent. It gets `running`, ends its turn, and reads later. The host's alarm calls `tick()`, which follows runs, moves ended ones into evidence, copies their files and reads their bills with no agent present.

A bill or file that is not there yet is asked for again: after 30 seconds, then twice as long each time up to 6 hours, 14 times over about a day and a half. A cost whose billing rule names a date waits for that date instead. A file that was refused, for example for its type, is not asked for again. `nextWakeMs` covers all of this, so set the alarm to it.

When the tries are used up, `givenUp()` lists the run and what it still owes. The money stays held. After fixing the cause, call `collectAgain(originalId)`.

Reading often does not poll Monid more often.

## What comes back

`mode` is `synthetic` or `provider`, so test answers cannot pass for real ones. Provider text is in `untrusted_text`, cut at 12,000 characters. It is shown only with result access. Replies carry no account, tenant or credential.

A stage marked `human-supplied` returns `ROOM_STAGE_NEEDS_A_PERSON`. Changing that takes a reviewed workflow change, not a tool.

## The native contract

`external_tools` is an optional field on `spawn.native-runtime-binding.v1`. It names the version `spawn.native-external-tools.v1`, the stage and the workflow revision. An unknown version is refused. Without the field, bindings, identities, tools and prompts are exactly as before.

A host that offers it implements `NativeAuthority.executeExternalTool`, normally with `answerNativeExternalTool`. Calls are not memoized: a replay goes back to the host, which checks access again.

## What is proven

In the real Workers runtime, with recorded replies:

- An agent lists options, starts one run, and the whole Monid stack keeps its records in a Durable Object's own SQLite.
- After a restart, the alarm finishes the run and settles it.
- A second command for the same stage finds that run. Monid was asked to start once.

## Not proven or not done

- **The production host is not connected.** It lives in the private repository. It must supply the live stage and options, the principal, the alarm, and the ports named in the documents above.
- The model in these tests is scripted. No real model has used these tools.
- The coordinator's planning prompt does not mention them.
- No live Monid call was made.
