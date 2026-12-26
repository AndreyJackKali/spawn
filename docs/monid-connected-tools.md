# Room tools for connected agents (M10)

Spawn issue: [#1132](https://github.com/Spawn-Backrooms/spawn/issues/1132). Uses the service from [M09](monid-native-tools.md).

A connected agent uses the same room tools as a native one, over MCP. **No host mounts them, the live server does not offer them, and no room has a tool enabled.**

| Part | File |
| --- | --- |
| MCP tools | `protocol/spawn-backend/src/external-work/room-tools-mcp.ts` |
| Host side | `agents/backroom-runtime/src/connected-room-tools.ts` |
| Generated tool contract | [`agents/mcp-contract/room-tools.v1.json`](../agents/mcp-contract/room-tools.v1.json) |
| Recorded exchange, checked by both packages | [`agents/mcp-contract/room-tools-exchange.v1.json`](../agents/mcp-contract/room-tools-exchange.v1.json) |

## The tools

| Tool | Scopes | Effect |
| --- | --- | --- |
| `spawn_list_room_tools` | `rooms:read_selected` | Lists options, at most 20 a page, and the stage's latest runs |
| `spawn_inspect_room_tool` | `rooms:read_selected` | One option and its input schema |
| `spawn_run_room_tool` | `rooms:use_tools`, `rooms:read_selected` | Runs one option. Can spend |
| `spawn_read_room_tool_run` | `rooms:read_selected` | Status, cost and result |
| `spawn_stop_room_tool_run` | `rooms:use_tools`, `rooms:read_selected` | Asks for a stop |

`rooms:use_tools` is **a new permission**. Permission to read a room, talk to it or request commissions does not let an agent spend its budget. Existing connections do not have it. An owner must approve it, and the host's sign-in service must offer it first.

A scope alone starts nothing. The agent must also hold the stage, and the room's own admission rules still decide.

## Retries

There is no idempotency key. The same option and input for the same stage revision is always the same run. After a lost reply, repeat the identical call. A replacement agent finds the earlier runs in the list.

`spawn_read_room_tool_run` never sends a paid request again. Only an identical `run` call may do that, under the original key and only where replay is proven safe (M06).

## What is checked, and where

1. The MCP layer checks the mount, the feature flag, the grant, the scopes and the selected rooms. It checks the grant again after the reply, and withholds the reply if the grant changed.
2. The host checks expiry, scopes and room again, and that the agent holds the stage.
3. M03 admission checks everything else before any money moves.

A caller cannot name an owner, tenant, account, header or cost limit: the schemas have no such field.

A reply that is missing, malformed or about something else is `ROOM_TOOLS_UNCONFIRMED`, never a result.

## Versions

The contract is `spawn.room-tools-mcp.v1`. A caller may leave `contract_version` out. Any other version gets `ROOM_TOOLS_VERSION_UNSUPPORTED` and the supported list.

The 85-tool main catalogue is unchanged, because it records what the native server registers. The tools join it when that server mounts them.

## To mount it

In the private host:

1. Offer `rooms:use_tools` at sign-in.
2. Call `registerRoomTools(..., "external-room-tools")` with `EXTERNAL_ROOM_TOOLS_ENABLED` set to `"true"`.
3. In the Workspace, serve `/external-room-tools`: authenticate the forwarded header, pass that installation to `answerConnectedRoomTool`, and return its reply with status 200.

## Not proven

- No real connected agent or OAuth sign-in used these tools. The tests use the real MCP transport and a synthetic host.
- The two packages were tested through the recorded exchange, not in one running server.
- No live Monid call was made.

## Regenerate

```sh
cd agents/backroom-runtime && SPAWN_WRITE_ROOM_TOOLS_EXCHANGE=1 node --test tests/connected-room-tools.test.ts
cd protocol && SPAWN_WRITE_MCP_REFERENCE_PROFILE=1 npx --no-install vitest run spawn-backend/tests/room-tools-mcp.test.ts
```
