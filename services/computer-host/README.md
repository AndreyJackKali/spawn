# Computer host

The service that will run beside virtax and give every Backroom a computer. [The specification](../../docs/backroom-computers.md) says what it does and why.

**It is being built, and it runs nowhere.** Nothing here was run on a real server.

| Part | File | State |
| --- | --- | --- |
| What every provider must do | [`src/provider.ts`](src/provider.ts) | Written |
| The suite that a provider has to pass | [`src/conformance.ts`](src/conformance.ts) | It also fails on each of a set of deliberately broken providers |
| What a clean-up may take, the same for every provider | [`src/sweep.ts`](src/sweep.ts) | Part of the suite |
| A provider for tests, kept in memory | [`src/providers/memory.ts`](src/providers/memory.ts) | Passes. It isolates nothing and runs no real program |
| The provider for virtax | [`src/providers/virtax.ts`](src/providers/virtax.ts) | Passes on a small fake of ours and on virtax's own test control plane, over gRPC. Never run on a real server |
| The host: takes operations, carries them out, picks them up after a crash | [`src/host.ts`](src/host.ts), [`src/journal.ts`](src/journal.ts) | Passes with the in-memory provider |
| Templates: prepare one machine, compare two copies, keep it ready | [`src/templates.ts`](src/templates.ts), [`src/toolsets.ts`](src/toolsets.ts) | Passes with machines that answer from a script |
| Commands: start once, read on from any byte, stop, time out | [`src/commands.ts`](src/commands.ts) | Passes with the in-memory provider |
| The room's screen: what runs, what it writes, files as they change. Two calls that only read | [`src/screen.ts`](src/screen.ts) | Passes with the in-memory provider. [Who sees it](../../docs/room-screens.md#who-sees-it) |
| The room agent: a new identity, the tool set's programs, activity | [`guest/agent.sh`](guest/agent.sh), [`src/agent.ts`](src/agent.ts) | The real script passes in a folder on a Linux machine. Not run in a real computer yet |
| Files under `/workspace`, and artifacts in and out | [`src/files.ts`](src/files.ts), [`src/transfer.ts`](src/transfer.ts) | Passes with the in-memory provider, and over real TLS to a stand-in for the object store |
| Saved copies of `/workspace`: pack, encrypt, send, read back, put back | [`guest/copies.sh`](guest/copies.sh), [`src/copies.ts`](src/copies.ts) | The real script passes with GNU tar in folders on a Linux machine, hostile archives included. Its bytes went over virtax's own test control plane, and to a stand-in for the object store |
| Picked files, packed for others to start with | [`src/packs.ts`](src/packs.ts), [`src/tar.ts`](src/tar.ts), [`src/secrets.ts`](src/secrets.ts) | Passes with the in-memory provider, and a real GNU tar unpacks the archive as it was. Keys, wallet keys, seed phrases and passwords are found where they are written as they usually are, never one that was packed or taken apart. Its owner is told which files to look at first |
| Figures for whoever runs it: how long work takes, what went wrong, what the gateway refused | [`src/measures.ts`](src/measures.ts) | Passes. It reads the host's own log and holds no room, file, site or key |
| The host on virtax, started from one settings file | [`src/start.ts`](src/start.ts), [`deploy/`](deploy) | Passes over virtax's own test control plane |
| The suite above on a real server | [`src/qualify.ts`](src/qualify.ts), [`src/testing/server-bench.ts`](src/testing/server-bench.ts) | Passes over virtax's own test control plane, all cases on one server, and leaves nothing there |
| How long things take on a server, how many fit, and whether a computer is alone, also from the server's own ports | [`src/measure.ts`](src/measure.ts), [`src/reach.ts`](src/reach.ts) | Runs to its end. Whether something is reached is tried with real sockets, once with and once without a wall. Its figures mean something only on a real server |
| Four of the [ten checks](../../docs/backroom-computers.md#tests) that a real server has to pass: a hundred computers from one template, one that uses up all it has, a full server, a thousand sleeps | [`src/checks.ts`](src/checks.ts) | Its programs really run, on Linux and without a machine around them, and each check notices when something is made wrong, or when nothing was used up. Not run on a server yet |
| The first check, through the gateway: names on a room's list that lead inside get it nowhere | [`src/through.ts`](src/through.ts) | A real program asks the real gateway's code, with a stand-in for the name servers. A gateway that only didn't get through doesn't pass. Not run on a server yet |
| The third check: a made-up key that a room uses is nowhere on the server | [`src/planted.ts`](src/planted.ts) | A real program uses it, and its real memory is searched, on Linux and without a machine around it. A search that couldn't have found the key on the disk, in the memory or in a packed log doesn't pass. Not run on a server yet |
| The fifth check: the power is cut in the middle of a step, and no computer is lost or doubled | [`src/cuts.ts`](src/cuts.ts) | Cut at every single step of a real host beside a server in memory, and with three rooms at random. It notices a lost note, one that is there twice, a second machine, also on virtax's own test control plane, and a sleeper that started anew. It cuts nothing where somebody else has a computer. No power was cut yet |
| Using a computer from a terminal, with SPAWN's own signed requests | [`src/drive.ts`](src/drive.ts) | Passes over real TLS |
| The signed API | [`src/server.ts`](src/server.ts) | Passes over real HTTP and TLS |
| The gateway's side of the host: open, shut, agree again after a restart, pass leases on | [`src/gateway.ts`](src/gateway.ts) | Passes with [the gateway's](../computer-gateway/README.md) own book, over its socket |
| What the host needs beside it: gateway, room agent, saved copies, tool sets | [`src/ports.ts`](src/ports.ts) | Interfaces |

## How the host keeps its word

- **An operation is written down before anything is done.** After a crash the host looks at what is there and goes on to what is wanted.
- **A computer is shut first and opened last.** Between the two it gets its own identity, and its network, disks and tool set are read back and compared with what was asked. Any difference keeps it shut.
- **Lost answers are looked up.** After eight tries the host gives the operation back to SPAWN.
- **The newest room lease wins.** Nothing is opened under an older one, and turning a room off takes the place of a wake that is still under way.
- **Nothing counts as saved until it was read back**, and what changed while a copy was taken still counts as unsaved.
- **A clean-up never takes what may be the only files.** It leaves a computer alone while anything is under way, until its own machine has its workspace, and when the journal doesn't know it.
- **Nothing opens by itself.** After a power cut or a lost journal, machines are taken in shut, and SPAWN's next operation opens them.

The contract with SPAWN is not copied here: [`src/contract.ts`](src/contract.ts) loads [`room-computer.ts`](../../protocol/spawn-backend/src/core/room-computer.ts), so there is one.

## virtax

- **It is found again by label.** Every machine, disk, network and point carries the computer, its generation, the operation and the time it was made. A change whose answer was lost is looked up, never repeated blindly.
- **Nothing may get out.** A machine's network is always given outright as closed, because virtax allows whatever isn't said.
- **A template starts small** and grows after it starts, because a machine made from a point has the point's size. A point from another virtax version isn't used.
- **It refuses a version it wasn't tested with.** The one it was tested with is 0.1.23, with virtax's [SDK](https://www.npmjs.com/package/virtax).

What virtax's test control plane can't show, and a real server has to: that labels show at once after a lost answer, that a disk is let go in time, how long anything takes, and that a machine really is alone.

[Set up a server](../../docs/virtax-server.md) says how to find out, step by step.

## Add a provider

Implement `ComputerProvider`, write a `Bench` for it (see [`src/testing/memory-bench.ts`](src/testing/memory-bench.ts)), and run every case of `CONFORMANCE` on it. A provider that passes only on a stand-in for its server has shown its logic, and nothing about isolation or speed.

## Check it

Node.js 24 or newer, from this folder:

```sh
npm ci --ignore-scripts
npm run check
```

`npm test` alone needs no install. It then skips the tests on virtax's own SDK and says so.
