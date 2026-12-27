# Computer host

The service that will run beside virtax and give every Backroom a computer. [The specification](../../docs/backroom-computers.md) says what it does and why.

**It is being built, and it runs nowhere.** Nothing here was run on a real server.

| Part | File | State |
| --- | --- | --- |
| What every provider must do | [`src/provider.ts`](src/provider.ts) | Written |
| The suite that a provider has to pass | [`src/conformance.ts`](src/conformance.ts) | 17 cases. It fails on each of 12 deliberately broken providers |
| A provider for tests, kept in memory | [`src/providers/memory.ts`](src/providers/memory.ts) | Passes. It isolates nothing and runs no real program |

The contract with SPAWN is not copied here: [`src/contract.ts`](src/contract.ts) loads [`room-computer.ts`](../../protocol/spawn-backend/src/core/room-computer.ts), so there is one.

## Add a provider

Implement `ComputerProvider`, write a `Bench` for it (see [`src/testing/memory-bench.ts`](src/testing/memory-bench.ts)), and run every case of `CONFORMANCE` on it. A provider that passes only on a stand-in for its server has shown its logic, and nothing about isolation or speed.

## Check it

Node.js 24 or newer, from this folder:

```sh
npm ci --ignore-scripts
npm run check
```

`npm test` alone needs no install.
