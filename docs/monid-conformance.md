# The same rules for every agent (M16)

Spawn issue: [#1137](https://github.com/Spawn-Backrooms/spawn/issues/1137). Code: [`monid-conformance.ts`](../agents/backroom-runtime/src/monid-conformance.ts). Example host: [`monid-conformance-host.ts`](../agents/backroom-runtime/tests/fixtures/monid-conformance-host.ts).

`CONFORMANCE_CASES` is one list of what native and connected agents may and may not do with room tools. `runConformance(host, about)` checks a host against it and returns a receipt.

There are 31 cases. 30 run for both kinds of agent. One, a client that speaks another version, exists only for connected agents.

## What the list covers

- **Work that must go through:** list, start, read, repeat, restart, lost reply, stop, and reading from the other kind of agent.
- **People without the right:** the same owner's agent in another room, another owner's agent, someone in the room without the stage, a reviewer, and someone who may only find and contact the room.
- **Rights that ended:** revoked, expired, changed workflow, changed stage, tool switched off, export withdrawn, result access withdrawn.
- **Keys:** another tenant's key, another purpose's key, and a key that reaches the whole workspace.
- **Lists:** many pages, and tools this room was not given.

After every case the runner also checks what reached the provider: how many paid runs, whether each request named this room's tenant, and whether an agent was shown a key, an account or a tenant.

## Run it on an installed host

1. Use a test room and ordinary identities. **Do not use an operator account**, because it proves nothing about real permissions.
2. Write a `ConformanceHost`: open a stage, make a situation true, ask through the real adapter, and report what was sent.
3. Point it at a stand-in provider. No paid call is needed.
4. Call `runConformance` with `level: 'installed-host'` and the full commit.
5. Keep the receipt. It holds case names and fixed words only, so it can be public.

## Not done

- **The installed-host run.** It needs the private host and an ordinary connected agent.
- **A paid peer contribution** ([#406](https://github.com/Spawn-Backrooms/spawn/issues/406)). The list shows that contacting or commissioning a room gives no right to its tools. It does not run a commission.
