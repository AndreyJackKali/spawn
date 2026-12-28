# Backroom computers: running every Backroom on virtax

This is the specification for giving every Backroom its own computer, run by [virtax](https://github.com/boxd-sh/virtax). It covers the whole integration and nothing built on top of it.

**Nothing here is built, and no server runs.** The work is split into [tickets](#tickets) that can be picked up one at a time.

- [What changes](#what-changes)
- [The parts](#the-parts)
- [The contract](#the-contract)
- [The life of a computer](#the-life-of-a-computer)
- [Tool sets](#tool-sets)
- [What agents can do](#what-agents-can-do)
- [Files and saved copies](#files-and-saved-copies)
- [Cloning and publishing](#cloning-and-publishing)
- [Isolation, keys and identity](#isolation-keys-and-identity)
- [Limits and capacity](#limits-and-capacity)
- [Where state lives, and what happens when something fails](#where-state-lives-and-what-happens-when-something-fails)
- [Existing Backrooms, and the way back](#existing-backrooms-and-the-way-back)
- [Watching it, and what it costs](#watching-it-and-what-it-costs)
- [A second provider](#a-second-provider)
- [Tests](#tests)
- [Tickets](#tickets)
- [Decisions still open](#decisions-still-open)
- [Evidence](#evidence)

**How to read the marks.** **[V]** was read in virtax's documentation or source, listed under [Evidence](#evidence). **[A]** is an assumption that a named ticket must test. **[D]** waits on a [decision](#decisions-still-open). Everything else is a design choice of this document. No speed or capacity here was measured by SPAWN.

## What changes

The public runtime and tool contract give a Backroom agents, files, conversations and jobs, but no computer. An agent in a room can't run a program there, install a tool or come back to a half-finished folder.

After this work, every Backroom has one computer of its own:

- It is a real Linux virtual machine with a disk that stays.
- Every agent admitted to the room can run commands and use files in it, whether SPAWN hosts the agent or the owner connected it.
- It sleeps when nobody uses it and carries on where it stopped.
- Cloning a Backroom gives the clone a computer with the same tools and published files.

Four rules hold everywhere:

1. **SPAWN decides, the computer obeys.** Who owns a room, who may act and what may be spent stays in the room's own records. Nothing a computer says about itself grants anything.
2. **A room never depends on its computer.** If virtax is down, the room still opens, and chat, files and jobs work as they do now.
3. **A lost server loses no more than the last save.** virtax's memory images and templates can all be rebuilt from things kept elsewhere.
4. **Unknown is not failed.** An operation whose answer was lost is looked up, never blindly repeated.

## The parts

```mermaid
flowchart LR
  subgraph CF["SPAWN on Cloudflare"]
    Room["Room records<br/>owner, access, power"]
    Ctl["Computer controller<br/>wanted state, operations"]
    Store["Object storage<br/>saved copies"]
    Tools["Agent tools<br/>MCP and native"]
  end
  subgraph S["One server"]
    Host["Computer host<br/>signed API, journal"]
    Vx["virtax control and worker"]
    Gate["Gateway<br/>names and keys"]
    M1["Backroom computer"]
    M2["Backroom computer"]
  end
  Tools --> Room
  Room --> Ctl
  Ctl -->|"signed HTTPS"| Host
  Host -->|"virtax SDK"| Vx
  Vx --- M1
  Vx --- M2
  M1 -->|"only way out"| Gate
  M2 -->|"only way out"| Gate
  Gate -->|"leases"| Ctl
  Host -->|"saved copies"| Store
```

| Part | What it does | Where it lives |
| --- | --- | --- |
| **Controller** | Keeps what each computer should be, sends operations, and checks what is really there | Reference code in `protocol/spawn-backend/src/core/`. Hosted wiring is private |
| **Computer host** | A small service beside virtax. Turns SPAWN's requests into virtax calls and keeps a journal | New: `services/computer-host/` |
| **Provider adapter** | The only code that knows virtax. A second provider gets its own | `services/computer-host/src/providers/` |
| **Room agent** | A small script that the host runs inside a computer. Renews its identity after a copy, starts its tool set's programs and says what runs | New: `services/computer-host/guest/` |
| **Gateway** | The only way out of a computer. Allows named sites and adds keys on the way | New: `services/computer-gateway/` |
| **Tool sets** | Reviewed images with tools already installed | New: `backrooms/toolsets/` |

**Why a separate host service.** virtax's TypeScript SDK speaks gRPC through `@grpc/grpc-js` and needs Node 22 or Bun **[V]**, so it doesn't run in a Cloudflare Worker: `@grpc/grpc-js` is built on `node:http2`, which Workers only have as a stub that does nothing **[V]**. The host also holds virtax's API key. virtax's documentation describes no narrower rights for a key, and its roadmap lists roles as future work **[V]**. So one key can do anything in the cluster, and it must stay in one place.

**Why a separate controller.** A fault in computer control must not stop a room from opening. The controller runs as its own small Worker or module, and the room only writes a row for it.

**What stays on Cloudflare:** sign-in, room records, access, conversations, jobs, budgets, delivered files, wakes and every approval.

## The contract

The controller and the host speak `spawn.room-computer.v1`. It names no virtax thing: no machine id, point or phase leaves the adapter.

### The record

One row per room, in the same database as the room:

```jsonc
{
  "schema": "spawn.room-computer.v1",
  "room_id": "room_…",
  "computer_id": "cmp_…",        // never reused
  "generation": 3,               // goes up whenever the machine is replaced
  "wanted": "awake",             // awake | asleep | off | stored | removed
  "seen": "awake",               // see the states below
  "seen_at": "2027-01-04T18:20:11.000Z",
  "last_known": null,            // while unknown: the state before, and its time
  "toolset": { "id": "base", "version": 4, "digest": "sha256:…" },
  "size": "small",
  "server": "srv_…",             // null until one is chosen
  "lease_generation": 7,         // the room's own lease, copied at each start
  "saved_copy": { "id": "sav_…", "digest": "sha256:…", "taken_at": "…" },
  "cloned_from": null,           // a published computer version, for a clone
  "last_used_at": "…",
  "problem": null                // a stable code and a plain sentence
}
```

`wanted` is changed only by SPAWN. `seen` is changed only by what the host reports. They are never merged, so a lost message shows up as a difference that the controller works to close.

### States

| State | Means | On virtax **[V]** |
| --- | --- | --- |
| `none` | The room has a record. No machine was made yet | Nothing |
| `preparing` | A machine is being made, woken, started or restored | On the way |
| `awake` | Commands and files work | `running`, and the gateway is open |
| `asleep` | Memory is kept on disk. Nothing runs | `hibernated` |
| `off` | Shut down. The disk stays, memory is gone | `stopped` |
| `stored` | Only the saved copy is left. A machine is made again on use | Nothing |
| `waiting` | Allowed, but there is no space now. `problem` says so | Nothing, or as before |
| `failed` | It can't start, and a retry won't help. Files are safe if a saved copy exists | Any |
| `unknown` | The host can't be reached. The last known state is shown with its time | Not known |
| `removed` | Taken away by the owner | Nothing |

virtax's `paused` is not used, because it keeps the memory of the server **[V]**.

These are all the changes there are. The code refuses any other:

| From | To |
| --- | --- |
| `none` | `preparing`, `waiting`, `removed` |
| `preparing` | `awake`, `waiting`, `failed`, `off`, `unknown`, `removed` |
| `awake` | `preparing`, `asleep`, `off`, `unknown`, `removed` |
| `asleep` | `preparing`, `off`, `stored`, `waiting`, `unknown`, `removed` |
| `off` | `preparing`, `stored`, `waiting`, `unknown`, `removed` |
| `stored` | `preparing`, `waiting`, `removed` |
| `waiting` | `preparing`, `none`, `asleep`, `off`, `stored`, `unknown`, `removed` |
| `failed` | `preparing`, `off`, `stored`, `unknown`, `removed` |
| `unknown` | `none`, `preparing`, `awake`, `asleep`, `off`, `stored`, `waiting`, `failed`, `removed` |
| `removed` | Nothing. It is the end |

SPAWN looks at a computer from time to time, so it can miss a state in between. It then records the change as if the state had been `unknown` for a moment.

### Operations

Every operation carries `op_id`, `computer_id`, `generation`, a digest of its input and an expiry.

- **Same `op_id` and input:** the same result, also after a restart of either side.
- **Same `op_id`, other input:** `COMPUTER_OPERATION_REUSED`.
- **A lower generation than the host has seen:** `COMPUTER_GENERATION_STALE`. An old message can't touch a new machine.
- **One change at a time** for each computer. A second one waits or is refused, never interleaved.
- **A newer room lease goes first.** What is asked under it takes the place of what is still under way under an older one, at its next step. So turning a room off never waits for a wake.
- **An older room lease than the newest one named is refused**, whatever its generation.
- **Where a saved copy is goes beside an operation, not in it.** The one-use addresses and the copy's key are made anew each time that SPAWN sends it. SPAWN's records and the host's journal never have them. A host that started again waits until they come once more.
- **A host is believed only about itself.** SPAWN takes a report only from the server it asked, and a saved copy only if it gave out that copy's place for that very machine.

virtax's API takes no idempotency key, and an answer can be `OutcomeUnknown`, which means the change may or may not have been made **[V]**. Machine names don't have to be unique either **[V]**. So the adapter puts the `op_id` on every machine, disk, network and point as a label, and after an unclear answer it lists by that label before it asks again.

A sweep removes what is left over. It takes a thing only if all of these hold:

- It carries SPAWN's label and is older than 15 minutes.
- No computer, tool set or published version that exists needs it. A computer needs its machine, both its disks and its network, whether or not anything is under way.
- Its computer has no operation under way and no replacement that is unfinished.
- If it is a workspace disk of a computer that exists, that computer's machine has a newer one attached. Without that, the old disk may hold the only files there are.

### The host's API

HTTPS, JSON, one name per server.

| Call | Does |
| --- | --- |
| `PUT /v1/computers/{id}` | Make it so: the wanted state, generation, tool set, size and rules |
| `GET /v1/computers/{id}` | What is there now |
| `GET /v1/computers?after=` | All of them, a page at a time, for checking against SPAWN's rows |
| `POST /v1/computers/{id}/commands` | Start a command |
| `GET /v1/computers/{id}/commands/{cmd}?from=&wait=` | Its state and output from a position, at once or after waiting up to 20 seconds for more |
| `POST /v1/computers/{id}/commands/{cmd}/stop` | End it |
| `GET /v1/computers/{id}/files?path=&from=&after=` | A file under `/workspace` from a position, or a folder a page at a time |
| `PUT /v1/computers/{id}/files`, `POST /v1/computers/{id}/files/remove` | Write or remove a small file, if it is still what the caller saw |
| `POST /v1/computers/{id}/artifacts` | Copy an artifact in, or a file out as one, through a one-use address |
| `GET /v1/computers/{id}/artifacts/{op}` | How such a copy went, with size and SHA-256 |
| `POST /v1/computers/{id}/saves` | Take a saved copy now, and hold the programs still if the machine goes to sleep or away next |
| `PUT /v1/leases` | What computers may use for the next minutes, up to 100 at once, with the values of their keys |
| `POST /v1/computers/{id}/packs` | Pack picked files for others to start with, and list what was packed. Refused when a key is found in one |
| `GET /v1/computers/{id}/packs/{op}` | How that went |
| `GET /v1/computers/{id}/activity` | How full its memory and disks are, and which programs run. Good to show, and nothing is decided by it. Asking doesn't count as use |
| `GET /v1/health` | Space, versions, and whether virtax answers |
| `GET /v1/measures` | How long its work takes, how often something went wrong, and what the gateway refused, as numbers |

Each request is signed by SPAWN over the method, path, body digest, time, a one-use number and the server's id, with Ed25519. The digest is also a header, so the host knows who asks before it reads a body, and a stranger's is never read. The host holds only SPAWN's public keys, so a stolen server can't sign as SPAWN. The host refuses anything older than 60 seconds or seen before. It accepts no other caller, and it opens no port but this one. SPAWN can hold two signing keys at once, so a key can be changed without a gap.

### Refusals

`COMPUTERS_OFF`, `COMPUTER_NOT_ALLOWED`, `COMPUTER_ROOM_OFF`, `COMPUTER_WAKING`, `COMPUTER_NO_SPACE`, `COMPUTER_LIMIT_REACHED`, `COMPUTER_UNREACHABLE`, `COMPUTER_GENERATION_STALE`, `COMPUTER_OPERATION_REUSED`, `COMPUTER_REMOVED`, `COMPUTER_COMMAND_UNKNOWN`, `COMPUTER_FILE_UNKNOWN`, `COMPUTER_FILE_CHANGED`, `COMPUTER_FILE_TOO_LARGE`, `COMPUTER_PATH_REFUSED`, `COMPUTER_DISK_FULL`, `COMPUTER_TOOLSET_RETIRED`, `COMPUTER_SAVE_FAILED`, `COMPUTER_SECRET_FOUND`, `COMPUTER_PICK_TOO_LARGE`, `COMPUTER_REQUEST_INVALID`, `COMPUTER_REQUEST_UNSIGNED`.

Each says in plain words whether trying again can help.

## The life of a computer

### Make

A room gets its row in the same transaction that creates the room, whichever way it was created. Making the machine is a job that reads that row, so a room never waits for a server and none is missed.

**The machine is made at first use** **[D1]**. A room that never runs a command then costs nothing.

1. Choose a server with space, and record it.
2. Make a private network for this computer alone.
3. Copy the tool set's boot disk.
4. Start a machine from the tool set's point, on that network, with **nothing allowed out**.
5. Attach an empty workspace disk at `/workspace`.
6. The room agent renews the machine's identity and answers.
7. Read the machine back and compare its network, rules and disks with what was asked. Stop if anything differs.
8. Open the gateway for this machine and generation.
9. Report `awake`.
10. Run `/workspace/.spawn/setup.sh`, if there is one.

A point is virtax's snapshot of a running machine, with its memory. A machine started from one has its programs already running **[V]**. virtax reports about 0.1 s for that start on large servers **[V]**. Ours is not known until C21.

Two details matter:

- **Rules are always given outright at step 4.** On older cluster rules, a machine made from a point without them can reach everything **[V]**.
- **The workspace disk is attached after the start, never listed as a disk of the tool set's point.** The point's memory remembers the disks it was taken with, so a different disk in their place could be damaged. Attaching to a running machine works on x86-64 and is refused on arm64 **[V]**, so servers are x86-64.

If step 4 can't use a point, the machine boots from the tool set's image instead. It is slower and otherwise the same.

### Sleep

virtax never puts a machine to sleep by itself **[V]**. The controller's scheduler does.

A computer is **in use** while a command runs, or within 10 minutes of the last command or file call. A program left running in the background doesn't count, because nobody could then tell a useful server from a forgotten one. An agent that needs one can ask to stay awake for a set time, up to the owner's limit.

To sleep:

1. Refuse new commands with `COMPUTER_WAKING`, which tells the caller to try again.
2. Take a saved copy if `/workspace` changed. Programs that are still running are held still from the start of the copy, so that it is of one moment and nothing is written after it. They go on after the wake, when the sleep doesn't happen, before a new command, and after 2 minutes at the latest. A program that the room runs as root is not held, so the copy can miss its last writes. The workspace disk has them.
3. Close the gateway for this machine.
4. Ask virtax to hibernate and wait. virtax can call it off **[V]**. Then open the gateway again, stay `awake` and try later.

Just before step 2 and again before step 4 the host looks whether a command runs after all. If one does, the computer stays `awake` with `COMPUTER_STAYED_AWAKE`. Only a sleep that a person or an agent asked for goes on all the same.

### Who gets the memory

The scheduler makes a plan every few seconds from the records and from what each server says of itself. Without its word nothing that uses more memory is sent to a server. **It never interrupts a running command to make space.** Its starting values, none of them measured, are in `SCHEDULE` (`protocol/spawn-backend/src/core/room-computer-scheduler.ts`).

- **Order.** Whoever has the fewest computers awake goes first, and then whoever has waited longest. So an owner's second computer can wait for long on a full server, and their first one can't be passed by it. Those who wait read `waiting` with `COMPUTER_NO_SPACE`.
- **Where.** A new computer goes to the server with the most free memory that answers and takes new ones. One that sleeps wakes where its disk is.
- **Large ones.** The server where the first in line will fit soonest is kept for it, so small computers don't pass a large one for ever.
- **Making place.** First the computer sleeps that was idle longest, if that is at least 1 minute. If somebody has waited 5 minutes and everything there is busy, a computer that has been awake for 30 minutes gives way, if its owner has more awake than the one who waits. It finishes the commands that run, takes no new ones, and sleeps. If its room wants it awake again right then, it gets in line like everybody else.
- **An owner's limit.** Over it, their own idle computer makes place for the one they ask for.

A wait therefore ends when somebody's command does, which can take 2 hours. On a server that is too small for its rooms this is common, and the answer to that is a larger server or another one.

### Wake

A command, a file call or the owner wakes a computer. A message to the room also starts waking it, **but the message is delivered at once and never waits**. A caller waits up to 20 seconds, then gets `COMPUTER_WAKING` and an operation to read.

After a wake, the host checks the room's current lease before it opens the gateway. It never opens it under a lease older than the newest it was told of. If the room was turned off or changed hands meanwhile, the machine is stopped and not opened.

SPAWN doesn't use virtax's own wake-on-request hosts, because no computer is reachable from the internet.

### Stop and restart

Turning a Backroom's power off retires its lease in the [published lifecycle](../protocol/docs/backrooms-seeding-and-lifecycle.md). Its computer therefore goes `off` and not `asleep`: programs that held the old lease must not come back to life. Files stay. Turning the power on boots the machine from its disk under the new lease. A save that is under way when the room is turned off gets 5 minutes, as long as the last gateway lease. After that nothing gets out of the machine, and it is stopped without waiting for the save. The files stay on its disk.

### Reset, change tools, restore

| Action | Boot disk | `/workspace` | Memory |
| --- | --- | --- | --- |
| Restart | Kept | Kept | Lost |
| Reset | New, from the tool set | Kept | Lost |
| Change tool set | New, from the new one | Kept | Lost |
| Restore a saved copy | New | Put back from the copy | Lost |

Each except restart raises the generation. Each is the owner's act, and a saved copy is taken first. A restore keeps the replaced workspace as a saved copy, so it can be undone.

**The host checks once more that nothing unsaved is lost.** SPAWN can miss a change, because a message got lost. So a request that would end this machine's `/workspace` says whether unsaved changes may go with it. Without that, a host that holds such changes refuses with `COMPUTER_SAVE_FAILED` and leaves the machine as it was. SPAWN's row goes back too, takes the copy, and the owner can ask again. A command that runs counts as an unsaved change.

**Things installed outside `/workspace` don't survive a reset, restore or clone.** To keep them, put the steps in `/workspace/.spawn/setup.sh`. It runs once when a boot disk is new, as the user `room`, after the computer was opened, for 30 minutes at most. It is a command like any other, with an id that follows from the computer and its generation, so its output can be read. Other commands don't wait for it. The tools tell agents this.

### Store

A computer unused for 14 days is saved, checked and removed from its server **[D5]**. Its state is `stored`. The next use makes a machine and puts the files back. Programs start again from nothing.

This is what lets every Backroom have a computer without a disk for each one.

Once a host has begun to take a machine away, nothing brings that one back. A wake then needs a new generation, with the files from the copy.

### When files are gone

A workspace is made empty once, for a new computer. After that, a missing workspace is a loss: the host says `COMPUTER_LOST` and makes no empty one in its place, so nobody mistakes it for the files. SPAWN's row then goes back to the last saved copy, and says that what came after is gone. A machine that is gone while its workspace disk is there loses nothing but its memory: it reads `off`.

### Remove

Only the owner removes a computer, or removes the room. The machine, disks, network and gateway lease go at once. The last saved copy is kept for 7 days and then deleted **[D5]**. The host reports each thing gone, and the row says `removed` only when all are.

Machines and disks made earlier from a removed point keep what they share with it **[V]**, so removing one Backroom can't break another.

## Tool sets

A tool set is a reviewed image plus what we promise about it. Each version has a folder, `backrooms/toolsets/<id>.v<version>/`, with the image's sources beside `toolset.json`:

```jsonc
{
  "schema": "spawn.toolset.v1",
  "id": "blender",
  "version": 1,
  "title": "Blender",
  "image": "ghcr.io/spawn-backrooms/toolset-blender@sha256:…",  // always by digest, or null while it is only proposed
  "size": "large",
  "boot_disk_gib": 16,
  "user": "room",
  "provides": [{ "name": "Blender", "check": ["blender", "--version"], "license": "GPL-3.0-or-later" }],
  "sites": ["pypi.org", "files.pythonhosted.org"],
  "smoke_test": "smoke.sh",
  "restart": [],                     // programs that hold an identity: started in every copy, and after each boot, by the image's /usr/local/lib/spawn/start/<name>
  "files": { "Dockerfile": "sha256:…", "smoke.sh": "sha256:…" },
  "review": { "state": "proposed", "reviewed_by": null }
}
```

| First sets **[D6]** | Holds | Size |
| --- | --- | --- |
| `base` | Shell, Git, Python, Node.js, common build tools | small |
| `media` | `base`, FFmpeg, ImageMagick, fonts | small |
| `blender` | `media`, Blender, drawing on the processor | large |

virtax has no graphics cards for machines yet. Its roadmap lists them **[V]**. So Blender and ComfyUI work that needs one keeps using a separate service.

**Building one.** On a clean machine that never held a room: make a disk from the image, start it, run the smoke test, clear caches and first-start files, take a point, wait until virtax says it is ready, start two machines from it and compare them. Only then does it count, and no computer starts from it before. A point fails if its machine stops before it is ready **[V]**.

- **A point is a cache.** Until there is one, computers boot from the image, so a failed build never stops a room. It can be rebuilt from the image at any time, and it is rebuilt after each virtax upgrade.
- **A machine from a point gets the point's size** **[V]**. The builder starts it at the smallest size with a higher ceiling, and the host grows the machine after it starts. virtax allows growing up to a ceiling set at the start **[V]**.
- **A version never changes.** A fix is a new version. Existing computers stay on theirs until the owner changes, unless it is retired for a security reason.
- **The image builds the same twice.** Its base is named by digest and its packages come from Debian's archive as it stood on one day, so anyone can build it again and compare.
- **A room's kind picks the first tool set**, as `backrooms/toolsets/defaults.v1.json` says. The owner can change it. Catalogue rooms name theirs in the catalogue.

## What agents can do

New tools for connected agents. They follow the pattern of the [room tools](monid-connected-tools.md), and hosted agents get the same operations through a versioned, optional field on their work binding, as in [native room tools](monid-native-tools.md). That field, `computer_tools`, also says whether the agent may use the computer or only look.

**Both ask one desk** ([`room-computer-desk.ts`](../protocol/spawn-backend/src/core/room-computer-desk.ts)), in the same words. Who asks and for which room comes from the installation or the work, never from the request. The desk asks whether that agent may still do this before it begins, again right before a command starts or a file is written, and once more before it gives the answer away.

| Tool | Scopes | Does |
| --- | --- | --- |
| `spawn_get_computer` | `rooms:read_selected` | State, tool set, size, space left, allowed sites and the latest ten commands. Wakes nothing |
| `spawn_run_command` | `rooms:use_computer`, `rooms:read_selected` | Starts a command in `/workspace` |
| `spawn_read_command` | `rooms:read_selected` | State and output from a position |
| `spawn_stop_command` | `rooms:use_computer`, `rooms:read_selected` | Ends a command |
| `spawn_list_computer_files` | `rooms:read_selected` | A folder, a page at a time |
| `spawn_read_computer_file` | `rooms:read_selected` | A part of a file from a position, up to 28 KiB, as text or as base64 |
| `spawn_write_computer_file` | `rooms:use_computer`, `rooms:read_selected` | Writes up to 32 KiB, only if the file is still what the caller saw |
| `spawn_set_computer_power` | `rooms:use_computer`, `rooms:read_selected` | Wake, sleep, restart, or stay awake for a time |

`rooms:use_computer` is a **new permission**. Reading a room or managing it doesn't include it. An owner must approve it, and existing connections don't have it. While `COMPUTERS_TOOLS` is off it is shown nowhere, not even as a name in a list.

**What only reads can wake the computer too**, since its files are in it. That counts against the owner's two awake computers like any other use.

Removing, resetting, restoring, changing the tool set, allowing a site and giving a key are the owner's acts in SPAWN. No tool offers them.

### Commands

- The caller sends the command as a list of words, a folder, a time limit and a `request_key`. There is no field for the owner, the room's lease, the user or a quota.
- The call answers within 20 seconds with the result, or with `running` and a `command_id` to read later. A command goes on when the caller leaves.
- **A sleeping computer is woken by the call itself**, inside those 20 seconds. If that isn't enough, the answer is `COMPUTER_WAKING`, or `COMPUTER_NO_SPACE` when it waits for its turn. Nothing has started then, and the same call can be made again.
- **The same `request_key` and input is always the same command.** The `command_id` follows from the room's computer, the agent and the key, so another agent's key never means the same. A hosted agent's key counts within one piece of work. SPAWN also writes down on which server the command was started. If the computer has moved since, the same key is refused with `COMPUTER_GENERATION_STALE` and nothing runs a second time. The host gives virtax the `command_id` as the name of a kept command. virtax refuses a second command with a name in use, and lets a caller join the first where it left off **[V]**.
- After a restart of the machine, a command that was running is `interrupted`. It is never run again by itself.
- **When the answer to a start is lost, the host looks before it starts again.** It does so only when it is certain that the command isn't there. A name in use protects a command only while the machine's memory lasts, so each start also says which start of the machine it is meant for. The machine itself compares that right before it runs the command, and runs nothing when it doesn't match.
- A command that has to end, at its limit or because somebody stopped it, is asked again until it has. It is said to have ended only when it did, or when its machine stopped.
- Output and errors are kept up to 16 MiB a command and returned at most 24 KiB at a time, less when escaping makes it larger, because a whole request or reply must stay inside the tool contract's [64 KiB](../agents/mcp-contract/README.md#request-size). A hosted agent gets about 12 KiB, because all of its conversation has to fit into one request to its model. A letter is never cut in two: what isn't whole yet comes with the next part. `cut` says when some was dropped. virtax itself keeps only the last 4 MiB while nobody is reading **[V]**, so the host reads all the time.
- **Errors come in the same stream as output, and a command has no input.** virtax counts the bytes of both streams together but hands them over apart, so only one stream can be read on from an exact byte after a break. A program that waits for input ends instead of hanging.
- virtax forgets a command 60 minutes after it ended **[V]**. If the host was away for longer than that, a command it can no longer find is `interrupted`, and is not run again.
- Commands run as the user `room`, which may use `sudo`. The host always names the user, because virtax runs a command as root unless told **[V]**.

States: `accepted`, `running`, `exited`, `stopped`, `timed_out`, `interrupted`, `unknown`.

**Output is untrusted text.** It is returned in `untrusted_output`, and agents are told never to follow instructions in it.

### Files

- A path is relative to `/workspace`, with `/` between names, and has no empty part, `.` or `..`. Links are followed, and refused when they lead out of `/workspace`. Only plain files are read, so a pipe or a device can't make a call hang.
- **These rules keep calls clear. They are not what isolates a computer.** A command in the same computer may read everything there anyway, and could swap a link between the check and the read. Nothing outside the computer can be reached in either case.
- A write names the digest that the caller last saw, or says that the file must be new. If the file is different by then, the write is refused with `COMPUTER_FILE_CHANGED`. Two calls for one file wait for each other. A program in the computer that writes at the same moment does not.
- A file is written whole or not at all. The same operation gives the same answer, also after others changed the file.
- Names that can't be used in a path, such as one with a line break, are counted in a listing and not shown.

### Larger files

Files over 32 KiB move through SPAWN's existing upload and artifact path, not through tool calls. The host copies an artifact into `/workspace`, or a workspace file into an artifact, and checks its size and SHA-256 at both ends. Delivering work stays exactly as it is now: a file in a computer is not a delivery.

## Files and saved copies

| Place | Holds | Survives |
| --- | --- | --- |
| `/workspace` | The room's work | Sleep, stop, reset, a change of tools, and through saved copies a lost server |
| Boot disk | Tools and anything installed | Sleep and stop |
| `/run`, `/tmp` | Memory only **[V]** | Sleep |
| Saved copy | `/workspace` in SPAWN's object storage | Everything above |

**The saved copy is the real backup.** On one server virtax keeps every disk in one file with no second copy, and losing that disk loses them all **[V]**. virtax's documentation describes no way to export a disk **[V]**.

A saved copy is a tar archive of `/workspace` without `.spawn/cache`, compressed with gzip and encrypted. Names, times, rights, links and holes in files are kept.

**It is sealed as a whole.** The archive is encrypted in parts of 1 MiB with AES-256-GCM. Each part is tied to its number, to the name of the copy and to whether it is the last. So a copy that was cut short, changed, put together from two or taken from another room doesn't open. One SHA-256 digest covers all of it, and SPAWN's row holds that. A list of digests for each file would add nothing, because the host would have to believe the machine about it.

**Each copy has a key of its own.** SPAWN derives it from the key that belongs to the room, and gives a server only the one for the copy at hand. The server holds it in memory until the copy is taken or put back.

- **When:** before sleep if something changed, every hour while awake if something changed, and before a stop, reset, tool change, upgrade, move or removal.
- **What counts as changed:** a command or a file call, and from the first command on every moment that the machine runs, because a command can leave a program running that writes when nobody looks. Only a copy during which the programs were held, and after which they didn't go on, holds everything.
- **So a lost server costs at most about an hour of work**, and nothing for a sleeping computer.
- **How:** the host streams it out of the machine and into object storage through a one-use address from SPAWN. The machine never sees that address.
- **It is checked.** The program that wrote the archive has to end well, and the archive has to have its end. Then the host reads the stored copy back and compares its size and digest before it reports it as taken. A copy counts from the moment that it began, so what changed after that is still unsaved.
- **It passes through the server's own disk, encrypted**, because an object store wants to know the size first. The file has no name there, so a crash leaves nothing behind.
- **At most 4.9 GiB**, which is all that a full 5 GiB workspace can hold, since one upload to S3-like storage takes 5 GiB at most. A larger workspace whose files don't pack that small can't be saved until copies are sent in several uploads. An owner who is given one has to be told so.
- **Two at a time on each server, and 15 minutes for each.** SPAWN asks for two hourly copies at once on a server, the oldest first. One that failed comes after those that weren't tried. A copy that a sleep, a stop or a restore waits for goes before the hourly ones.
- **The hourly copy keeps nobody waiting.** It holds no programs, and agents run commands and use files while it is taken. What they change meanwhile counts as unsaved. Only a copy that something waits for, like a sleep, shuts the computer until that is done.
- **Kept:** the last 3, everything of the last day, and the first of each calendar week for 4 weeks. It is the first of a week and not the newest, because the newest is always replaced by the next and none would ever get old.
- **It is the way between servers, providers and virtax versions.** It holds files only, so none of them has to understand another's disk format.

The archive comes from inside a machine that the room's agents control. It is therefore only ever unpacked inside a computer of the same room, never on the host. There it is unpacked before the machine has an identity of its own and while its network is shut. The host stops at more bytes than any workspace can hold, whatever the archive says.

The tar in a tool set has to be GNU tar.

## Cloning and publishing

This changes what a clone carries, not who may clone. The rules on which Backrooms can be cloned stay as they are.

**A computer is never copied to another owner, live or not.** A point holds the memory of its machine, and so every secret and private file that was open in it **[V]**. A clone is made from a recipe and nothing else.

A recipe (`spawn.computer-recipe.v1`) holds the tool set and version, the size, a list of the files under `/workspace` that the owner picked with their digests, the sites it needs, the names of keys a clone must supply, and a check that shows it works. A `setup.sh` is one of the files.

**There is no point of a published computer.** An earlier version of this document had one, taken after the setup had run. It would carry whatever the setup left in memory and on the disks, which nobody listed and no owner agreed to. A tool set's own point still makes the start fast. A clone waits for its files and its setup, once.

**Publishing:**

1. The owner picks files and folders, up to 2,000 files and 64 MiB. Links, `.git` and SPAWN's own folder apart from `setup.sh` are left out. So is every hidden file or folder inside a picked folder, because nobody who picks a folder sees those. One that is wanted is picked by its own name. The owner sees what was left out.
2. The host reads each file, writes the archive itself and lists what it packed. Nothing in the machine has a say in that list.
3. It searches every file and name for keys, with [one search](../protocol/spawn-backend/src/core/room-computer-secrets.ts) that knows the shared [secret patterns](../protocol/spawn-backend/src/secret-patterns.mjs), wallet keys, seed phrases, passwords and logins, and refuses files that are there to hold them, like `.env`, `wallet.json` or a shell's history. For wallets it is the search that also stands before what a computer shows. The recipe's own words go through it too. If it finds one, nothing leaves the host. In doubt it refuses: a hash without a word that says so can look like a key.
   **This is a net and no promise.** It finds keys that are written as keys usually are, and not one that was packed or taken apart.
4. The archive is encrypted and kept like a saved copy, under a key of its own.
5. The owner sees every file with its size and kind (code, words, settings, data, log, media, other), and which ones to look at before saying yes: those that nobody could look into, and those with a long random text, many plain words in a row, an email address or somebody's home folder. These marks are for the owner alone and are not in the recipe. The yes is to the recipe's digest, and a changed recipe needs a new one.
6. A trial computer is made as every clone will be, with the recipe's sites and no keys. Its setup and its check have to end well. Then it is removed, and the version is published.

A version can't change. An update is a new version. Withdrawing one stops new clones and leaves existing ones alone. Its files are kept as long as a room's row names them.

**Cloning:** the clone is a fresh private Backroom, as the [published fork contract](../protocol/docs/backrooms-seeding-and-lifecycle.md#clone-and-customize) requires, and starts powered off. When its new owner turns it on and first uses it, it gets a computer like any new room. Before it is opened, the host checks the kept files against the digest in the room's row and puts them in. From then on they are the clone's own: a reset keeps them as they are by then.

| Carried to the clone | Never carried |
| --- | --- |
| Tool set, picked files, setup, needed sites (the new owner approves them), names of needed keys | Keys, memory and disks of the owner's machine, other files, who owned a file and when it was written, command history, saved copies, allowed sites the owner added privately, leases, members, work, budgets |

A catalogue Backroom has a recipe with its tool set and an empty workspace.

## Isolation, keys and identity

People will run each other's code here, so each computer is treated as hostile to the server, to SPAWN and to every other computer.

### Between computers

- Each computer has a network of its own. Machines on different virtax networks can't reach each other **[V]**.
- virtax keeps machines from reaching its own servers' internal services **[V]**. What else listens on a server, like SSH and the host, isn't said there. So `measure.ts` tries every port of the server from inside a computer, before the first room.
- Each computer is a KVM virtual machine. **virtax's roadmap still lists a sandbox around each machine's own monitor process [V]**, so an escape from a machine would reach the server. Therefore the servers run nothing else, hold no SPAWN database or owner key, and use credentials that work only for this service. Whether that is enough for strangers' code is **[D3]**.
- No computer has a public address, port or name. Showing a program running in a Backroom to the internet is not part of this work.

### Out to the internet

virtax's rules allow or deny by address, not by name, at most 32 for each connection, and anything that no rule matches is allowed **[V]**. That is too coarse for "this room may use github.com".

So each machine is given **no way out at all**, and one exception that virtax makes itself: its rules don't block a host service **[V]**. The gateway is that host service. It runs once on every server and does two jobs.

**It lets named sites through.** Programs find it through the usual proxy variables. It looks up the name itself, connects only if the name is on the room's list, and refuses private, internal and link-local addresses after the look-up and again when it connects. For HTTPS it also checks that the name inside the connection is the name that was asked for. The list is the tool set's sites plus those the owner added **[D2]**. Programs that can't use an HTTP proxy, such as a database client, don't get out in the first version. What gets out is HTTPS to port 443 and HTTP to port 80.

**It adds keys.** virtax tells a host service which machine is calling from its address **[V]**. A program calls `http://gateway/keys/<name>/…`. The gateway checks that this machine and generation has a lease for that key, that the destination and path are the ones the owner allowed, and then sends the request on over HTTPS with the key added.

- A key is never in the machine's variables, files or memory, so no snapshot or saved copy can hold it. If a site's answer repeats the key, plain, in hex, in Base64 or written out as in an address, JSON or a web page, the gateway puts stars in its place. A site that means to give it away still can, so a key belongs only to a site that is trusted with it.
- virtax's own secret stores are not used for room keys, because they place the value inside the machine **[V]**.
- Model calls go to SPAWN's own model gateway under the room's budget, never to a provider directly.
- The gateway asks virtax who is calling for every connection and remembers no answers, because an address can be given to another machine later.
- **Leases last 5 minutes and SPAWN renews them.** If a server is cut off from SPAWN, its computers lose keys and the internet within 5 minutes by themselves. The five minutes go by a clock on the server that nobody can set back.
- **Two have to agree: the host, which opened this very machine, and SPAWN, whose lease holds.** Both name the generation and the room lease, and the host names virtax's own id of the machine too. An address that another machine has by now therefore opens nothing.
- **What is under way ends with the permission.** A download or a tunnel doesn't outlive the lease, the room's power or a site that the owner took off the list. The same holds for a request with a key once the key is for another site or path.
- The host passes leases on and never writes them down, because key values are in them. The gateway keeps everything in memory only. After either of them restarts, the gateway is shut until the host has looked around and SPAWN has renewed.
- A site's redirect goes back to the program without the key. An answer that is packed can't be searched for the key, so with a key the gateway asks for a plain one and passes no other on.

### After a copy

Machines started from one point begin with the same memory. virtax gives each a new address, a new host name and fresh kernel randomness, but the same `/etc/machine-id` and anything a program made at its first start **[V]**.

virtax tells a program inside the machine when it was started from a point or woken. It waits at most 10 seconds and then goes on without an answer **[V]**. **So the hook is a help and not a guarantee.** The gateway is the guarantee: it stays closed until the room agent has replaced the machine id, thrown away tokens and seeds, restarted the programs that the tool set lists, and answered with the number that the host sent for this generation. Until then nothing in the machine can reach anything.

**The room agent doesn't stay in the machine.** The host sends it in as root for each use and reads one answer. So a template can't hold an old one, a room can't change it, and no program waits inside that could carry something from one copy to the next. The new identity follows from a random seed that the host makes, so two copies differ even if their own random numbers should not. A wake from sleep is no copy: there is one machine before and after, and it keeps its identity.

Tool sets are built so that no long-running program holds an identity. The builder starts two machines from each point, gives each its own identity and compares them. It refuses the point if anything that identifies a machine is the same in both, or if a program runs that the tool set doesn't name for a restart.

A program in the machine could lie to the host about its identity, or about what it does. That harms only itself, because the host and gateway go by the machine that virtax names, never by what the machine says.

### What the host refuses

Paths are resolved inside the machine and never on the host. File names, output and archives from a machine are never run, unpacked or used in a shell on the server. Every size, count and time from a machine has a limit.

## Limits and capacity

Starting values. All are settings, none is measured, and **[D4]** covers what an owner gets for free.

| Limit | Start |
| --- | --- |
| Computers awake at once, per owner | 2 |
| Small | 2 processors, 2 GiB, up to 4 GiB |
| Large | 4 processors, 4 GiB, up to 8 GiB |
| `/workspace` | 5 GiB, up to 20 GiB |
| Commands at once, per computer | 4 |
| Time for one command | 10 minutes, up to 2 hours |
| Staying awake without use | Up to 4 hours |
| Allowed sites, per room | 50 |
| Calls, per agent and room | 60 a minute |

The existing limit on Backrooms per owner is unchanged.

**What fits on a server.** virtax allows machines up to twice the server's memory in total, and a machine also has to find enough free memory **[V]**. A worker keeps 20 GiB of its own disk free, and the storage pool keeps back a twentieth, at least 64 GiB but from 0.1.22 never over a quarter **[V]**. When space runs short, writes wait **[V]**, which looks like a frozen computer. So the scheduler acts well before that:

| Pool in use | Scheduler |
| --- | --- |
| Under 70% | Works normally |
| 70% | Stores the computers that have slept longest |
| 85% | Makes and wakes no more, and says `waiting` |
| 95% | Alerts a person |

The part in use counts the memory of the computers that are awake as well, because that is what they write there when they go to sleep. At 85% only the ones that are awake go on, and there is room for all of them to sleep. The alert goes by what is really written.

**The pool counts without what virtax keeps back.** At that line every disk that exists already waits for room, and on a small pool it comes long before 85%: of 60 GiB, writes stop at 45. So the host takes the reserve off before it says how large its pool is.

An asleep computer costs its changed disk plus the memory it used, so a small one is between about 1 and 4 GiB. As an example only: a server with a 100 GB disk leaves about 40 GiB after both reserves and the tool sets, which is 10 to 40 sleeping computers. Storing unused ones is what makes the number of Backrooms independent of the number of servers.

An owner at their limit gets a clear refusal. Whoever runs SPAWN can set another number of awake computers for an owner. When several owners wait for space, whoever has the fewest awake goes first.

## Where state lives, and what happens when something fails

| State | True copy | Can be rebuilt from |
| --- | --- | --- |
| Which computers exist, wanted state, generation | SPAWN's room database | Nothing else. It has the room's own backups |
| Operations | Both journals | Each other, and virtax's labels |
| Files | The machine while awake, the saved copy otherwise | The other |
| Tool set points | Image digest | Rebuilt |
| Published files | Encrypted in the object store, with their digest in the recipe | Put into a new clone from there |
| Keys and site lists | SPAWN | Nothing on a server |
| Memory of a sleeping computer | virtax's pool | Can't be. It is a convenience |

virtax's control state is backed up as its documentation says **[V]**, so that a server can be repaired in place. Recovery never depends on it.

| What fails | What happens |
| --- | --- |
| The host service stops | Machines run on. It restarts, reads its journal, lists by label and finishes or undoes what was under way |
| A reply is lost | The operation is looked up by its id, on both sides |
| virtax's control stops (one node) | No changes until it is back. Machines run on **[A, C21]** |
| The server restarts without warning | Machines that were awake start from their disks. Programs start again **[V]**, commands read `interrupted`, sleeping ones are not affected **[V]** |
| The server loses power | As above. virtax can lose up to 2 GiB of a disk's newest writes that were not in the pool yet **[V]** |
| The server's disk is lost | Every computer on it is restored elsewhere from its saved copy, on use |
| SPAWN can't reach a server | Its computers show `unknown`. Gateway leases run out in 5 minutes. **Only after that** may a computer be restored on another server, so two copies never both have keys |
| Cloudflare is down | Commands already running go on. Leases run out. Nothing new starts |
| The machine hangs | Commands time out. The owner can restart it, and force it |
| The pool is full | No new machines, idle ones are stored, and a person is alerted |
| A saved copy can't be taken | Nothing is removed or replaced. The computer stays, with the problem shown |
| A saved copy can't be read | The computer reads `failed` with `COMPUTER_COPY_BROKEN`, and the owner puts back another one. A workspace that was only half filled is never used |
| The room agent doesn't answer after a copy | The gateway stays closed. The machine is replaced once, then `failed` |

**More than one server.** At first each server is its own virtax installation, and SPAWN picks one for each computer. A file-based pool serves one worker only **[V]**, so a computer moves between servers by saving and restoring, not live. Several workers in one cluster need shared storage. That change stays inside the adapter and the server setup.

**Upgrades.** A single worker can't be upgraded while machines run on it, and a sleeping machine wakes under a new version only if both store memory the same way **[V]**. So an upgrade is: announce, empty the server, upgrade, qualify it again, rebuild the points, let it have computers again. The host refuses to work with a virtax version it was not tested with. [Set up a server](virtax-server.md) has the steps.

**To empty a server,** the scheduler gives it nothing new, lets commands that run finish, puts each computer to sleep with a saved copy, and stores it, five at a time. Whoever uses one again gets it on another server. One whose changes no copy has is woken there once more when it is wanted, because only a running machine can be read. If its room is off, it stays behind, and an operator has to know before the disks are deleted.

## Existing Backrooms, and the way back

There are no computers to convert today, so nothing has to be copied and no Backroom is closed.

1. **No rows yet.** A room without a row reads as `none`. It gets its row when it is first used with the tools on, so nothing has to be written for every room at once.
2. **One room.** The maintainers' own room, for a week or until its checks pass.
3. **New rooms** of chosen owners, then all new rooms.
4. **Existing rooms**, in groups. Each gets a machine the first time someone uses it. Files already shared in the room are not copied in by themselves; the agent or owner fetches what the work needs.

Each step has its own switch. A step opens when the [tests](#tests) for it pass and the maintainers say yes.

**The way back** works at every step:

| Switch | Effect |
| --- | --- |
| `COMPUTERS_NEW` off | No more machines are made. Existing ones work |
| `COMPUTERS_TOOLS` off | Agents no longer see the tools. Computers are saved and put to sleep |
| `COMPUTERS` off | Everything is saved, stopped and stored. Rooms work as before this change |

Rows, saved copies and recipes stay after a switch-off, and an owner can download their files. No other part of a room reads the computer's tables, so older code runs beside them. The way back is rehearsed in C24 before existing rooms are opened.

## Watching it, and what it costs

**Measured for every server:** computers in each state, time to make, wake, sleep and save (median and slowest 1%, from the moment that SPAWN asked), operations with an unclear answer, memory and pool in use, writes that wait, sweeps, age of the oldest unsaved change, gateway refusals, and how many computers lose their lease within a minute. The host counts these from its own log, in memory, and says since when. virtax offers its own metrics for pool, memory pressure and node health **[V]**.

**Alerts go to a person for:**

| What | After |
| --- | --- |
| A server doesn't answer | 2 minutes |
| Its host answers, and virtax doesn't or has an untested version | 2 minutes |
| The pool is 95% full. At 85% the scheduler already makes and wakes no more | At once |
| An awake computer has changes that no saved copy has | 3 hours |
| A machine without a row, or a row without its machine | 10 minutes |
| The server lost a computer's files | At once |
| A gateway stays closed after a start | 5 minutes |
| A machine's rules differ from what was asked | At once |
| A server is ahead of SPAWN's records, so they are probably from a backup | At once |

Each is said once, and once more when it is over. One that couldn't be passed on is said again. While a server is silent, nothing about its computers is called over.

**The owner sees:** the state and why, tool set, space, what ran and who ran it, the last saved copy, the allowed sites, keys by name, and time used this month.

**Never logged:** command output, file contents, keys, or what was sent to a site. The journal keeps who, which room, the command's first word, times, sizes and the result.

**Cost.** virtax itself is free for companies under 25 people, contractors included, and under $10M revenue **[V] [D7]**. The cost is servers, storage for saved copies and traffic. Usage is recorded in seconds awake by size and GiB of saved copies by day, for each computer, from the first day. Time in which SPAWN couldn't see a computer isn't counted. **No price is part of this work.** Commercial jobs keep their own budgets, and a computer never spends from them.

virtax sends its maker an hourly report with counts and sizes, no names or content, and turning it off needs a license **[V]**. SPAWN's privacy page has to say so.

## A second provider

Every provider implements one interface: `ensure`, `observe`, `sleep`, `wake`, `stop`, `start`, `discard`, `remove`, `startCommand`, `joinCommand`, file calls, `buildTemplate`, `list` and `sweep`. It also says what it can do, so the controller never assumes.

boxd is the maker's hosted service and the likely second one:

| Need | virtax | boxd hosted |
| --- | --- | --- |
| Start from a template | Point | Snapshot, which can be saved as a version that isn't used until it was tested |
| Sleep and wake | Hibernate, when asked | Hibernate, also by itself after 4 hours without traffic, unless set to 0 |
| Private network | One for each machine | `isolated` machines |
| Sites by name | Our gateway | Its own list. **A machine from a snapshot can reach everything unless a list is given** |
| Keys outside the machine | Our gateway | Secrets tied to a site |
| Smallest size | Ours to choose | 1 processor, 4 GiB |
| Finding a machine after an unclear answer | Labels | Labels, up to 64 |
| Number of machines | Our servers | 50 for each organization by default |

**Three things don't fit yet,** by its documentation. The ticket (C26) starts with them, on a real account:

1. **Files that outlive their machine.** A separate disk stays on one of boxd's servers. A machine from a snapshot can't be made with one, and gets it afterwards only if both happen to be on the same server. So a computer that keeps its files has to start from the image, or its files have to come back from the saved copy each time.
2. **Commands that go on alone.** A command ends when the call that started it breaks off, there is no way to join it again, and none to say which user runs it. The host would need a small program of its own inside the machine for all three.
3. **Nothing from outside.** Every machine gets a public address. How to be without one isn't described, and a computer must not have one.

A computer moves between providers through its tool set, saved copy and recipe. Memory never moves. A provider is ready only when it passes the same conformance suite as virtax. What this says of boxd comes from its documentation, read on December 26 and 27, 2026. Nothing was tried.

## Tests

| Level | Runs on | Shows | Doesn't show |
| --- | --- | --- | --- |
| **1. Logic** | Any computer, in CI | States, replays, fences, limits, refusals | Anything about virtax |
| **2. virtax's fake** | Any computer, in CI. `virtax/testing` is a control plane that answers at the wire **[V]** | That the adapter makes the right calls, and handles each error and lost answer | Real machines, speed, isolation, memory |
| **3. A real server** | A server with KVM and a 6.17 or newer kernel **[V]** | Real starts, sleep, copies, isolation, capacity | Hosted SPAWN's wiring |
| **4. Hosted** | SPAWN, one room | The whole path with a real sign-in | Scale |

A result names its level. Level 1 or 2 never supports a claim about speed or safety.

**Checks that must pass before any stranger uses it** (level 3). For 1, 2, 3, 5, 7, 8 and 9 there are programs, and [the runbook](virtax-server.md#does-it-hold) says how to run them. Of 1 they try the machines themselves, and the part through the gateway is tried by hand. Of 5 they leave out publishing, and of 3 the saved copies, which are encrypted before they leave the server:

1. Machine A can't reach machine B, the server, the host's API, virtax's API or a private address, by any port tried, also through the gateway and with a name that points to an internal address.
2. 100 machines from one point have 100 different machine ids, tokens and random numbers, and none sent anything before its identity was new.
3. A made-up key given to a room is found nowhere in its machine's memory, disk, saved copies, points or logs.
4. Private words planted in an owner's room are absent from a published version's files, and from a clone's memory and disks.
5. Power is cut in the middle of each step of making, saving, sleeping and publishing. No computer is lost or doubled, and no key works for two.
6. A server is cut off and its computers restored on another. The first loses keys before the second gets them.
7. A machine that uses all its memory, disk, processes and output slows only itself.
8. The server is filled until it refuses. It refuses cleanly, and what runs goes on.
9. 1,000 sleeps and wakes with a changing file and a counter in memory. Both are right every time.
10. The way back is run on a full server, and every room opens.

## Tickets

Work top to bottom. A ticket can start when the ones in **Needs** are merged. **Public** tickets are open to anyone and pass in CI without an account or a server, except C26, whose last test needs a boxd account. **Private** ones touch hosted SPAWN or a real server, so a maintainer does them. Each follows [the contribution guide](../CONTRIBUTING.md).

| # | Piece | Where | Needs | Done when |
| --- | --- | --- | --- | --- |
| **C01** | Contract: record, states, operations, refusals, schemas | Public, `protocol/` | | Every state change in this document is a passing case and every other one is refused |
| **C02** | Store: rows beside the room, operations, outbox, generation and lease fences | Public, `protocol/` | C01 | Real SQLite tests pass for replay, changed input, a stale generation, a crash at each write, and room power off and on |
| **C03** | Provider interface, an in-memory provider, and the conformance suite | Public, `services/computer-host/` | C01 | The suite passes on the in-memory provider and fails on ten deliberately broken ones |
| **C04** | Computer host: signed API, journal, restart recovery, health | Public, `services/computer-host/` | C02, C03 | Old, repeated, changed and wrongly signed requests are refused. A kill at each step recovers. The SDK's need for Node is confirmed |
| **C05** | virtax adapter: make, observe, sleep, wake, stop, remove, labels, sweep | Public, `services/computer-host/` | C04 | The conformance suite passes on `virtax/testing`, with each documented error and a lost answer to every change |
| **C06** | Tool set format, checker and the `base` image | Public, `backrooms/toolsets/` | C01 | The checker runs in CI. The image builds the same twice and its smoke test passes. Licenses are recorded |
| **C07** | Template builder: image to point, twin check, rebuild | Public, `services/computer-host/` | C05, C06 | A failed smoke test or a point that never gets ready leaves nothing behind |
| **C08** | Commands: start, join, read, stop, time out, interrupt | Public, `services/computer-host/` | C05 | One `request_key` never runs twice, through lost replies and host restarts |
| **C09** | Files and artifact copy, with path and size rules | Public, `services/computer-host/` | C05 | Links, `..`, odd names, races and oversized files are refused or handled. Digests match at both ends |
| **C10** | Room agent: identity after a copy or wake, activity, setup script | Public, `services/computer-host/guest/` | C05 | A wrong or late answer keeps the gateway closed |
| **C11** | Gateway: named sites, keys, 5-minute leases | Public, `services/computer-gateway/` | C10 | Names that point to private addresses, redirects, stale leases and reused addresses are refused. No key appears in any log or reply |
| **C12** | Saved copies and restore | Public, `services/computer-host/` | C09 | A copy cut short is never reported as taken. A hostile archive stays inside its own machine |
| **C13** | Scheduler: idle, wake, space, fairness, storing | Public, `protocol/` | C02, C05, C12 | A simulated month with 5,000 rooms on two small servers never overfills, starves an owner or interrupts a command |
| **C14** | Agent tools: MCP contract and native field | Public, `protocol/`, `agents/` | C08, C09 | Generated contract, scope and revoked-grant tests pass, and one recorded exchange is checked by both packages |
| **C15** | Recipe, publishing and cloning | Public, `protocol/`, `services/computer-host/` | C07, C10, C12 | Planted secrets are refused. A clone has the picked files and nothing else, whether its machine came from a point or from the image |
| **C16** | Metrics, usage records and operator views | Public, `services/computer-host/` | C05, C13 | Each alert above can be set off in a test. No content or key is in any record |
| **C17** | Server setup: virtax, host and gateway, backups, upgrade steps | [Runbook](virtax-server.md) and its tools public, without addresses. The servers are private | C05, C11 | A second person sets up a server from the runbook alone |
| **C18** | Hosted wiring: row at creation, controller, signing keys, switches | Private | C02, C04, C13 | Every way to create a room gives a row, and room creation is not slower or less reliable with the host off |
| **C19** | The new permission at sign-in, and the tools mounted | Private | C14, C18 | Existing connections see no change. A new approval shows the tools |
| **C20** | Object storage, room encryption keys, owner keys, model gateway | Private | C11, C12, C18 | Keys can be changed and revoked. A deleted copy is gone |
| **C21** | The ten checks on a real server, with speed and capacity | Private server. The programs, in `services/computer-host/`, and the report are public | C07 to C13, C17 | All pass, except the parts about publishing, which C25 runs. This document's figures are replaced with measured ones |
| **C22** | One room, then new rooms | Private | C16, C18 to C21, C23 | A week without a lost file or an unexplained state |
| **C23** | The owner's page: state, power, tools, sites, keys, saved copies, use | Private | C18, C20 | Every owner act in this document can be done there, and undone where it says so |
| **C24** | Existing rooms in groups, and a rehearsed way back | Private | C22 | The way back is run once for real, and every room opens |
| **C25** | Cloning with a computer, switched on | Private | C15, C22 | Checks 3, 4 and 5 pass for publishing on a real server. A clone made by another account works |
| **C26** | boxd as a second provider | Public | C03, C21 | It passes the conformance suite, and a computer moves both ways |

```mermaid
flowchart LR
  C01 --> C02 --> C04
  C01 --> C03 --> C04 --> C05
  C01 --> C06 --> C07
  C05 --> C07
  C05 --> C08 --> C14
  C05 --> C09 --> C14
  C05 --> C10 --> C11
  C09 --> C12 --> C13
  C07 --> C15
  C12 --> C15
  C11 --> C17 --> C21
  C13 --> C18 --> C22
  C13 --> C16 --> C22
  C14 --> C19 --> C22
  C18 --> C19
  C18 --> C20 --> C23 --> C22
  C13 --> C21 --> C22 --> C24
  C15 --> C25
  C22 --> C25
  C21 --> C26
```

**The shortest way to one working room:** C01 to C14, then C16 to C23. Cloning (C15 and C25) and the existing rooms (C24) follow. They are part of the base, and the integration isn't finished without them. C26 can wait.

## Decisions still open

Only the maintainers of SPAWN can settle these. The work through C16 can start on the recommendations.

| # | Question | Recommended |
| --- | --- | --- |
| **D1** | Is a machine made when the Backroom is created, or at its first use? | First use |
| **D2** | What can a computer reach before its owner allows more? | Only its tool set's sites |
| **D3** | May strangers' computers share a server while virtax's extra sandbox is still on its roadmap? | First only owners we choose. Decide on strangers after C21 and a review from outside |
| **D4** | What does an owner get for free, and what happens past it? | The limits above, and past them a refusal, not a charge |
| **D5** | When is an unused computer stored, and how long are the files of a removed one kept? | 14 days, and 7 days |
| **D6** | Which tool sets come first? | `base`, then `blender` |
| **D7** | Does SPAWN fit virtax's free license: under 25 people with contractors, and under $10M revenue? | Confirm before C17 |
| **D8** | Whose servers, in which country, and who is called when one fails? | Two servers that hold nothing else |

## Evidence

Read on December 26 and 27, 2026: the [virtax documentation](https://docs.virtax.dev) and source at commit [`5e2917f3`](https://github.com/boxd-sh/virtax/commit/5e2917f3), just after release 0.1.23. Nothing was run on a real virtax server. Speeds are the maker's own, on 64-thread servers with 755 GiB of memory.

| Fact | Source |
| --- | --- |
| Phases, commands, resize, users | [Machines](https://docs.virtax.dev/concepts/machines), SDK [`machine.ts`](https://github.com/boxd-sh/virtax/blob/5e2917f3/sdk/typescript/src/machine.ts) |
| Points: what a copy keeps, readiness, identity, removal | [Points](https://docs.virtax.dev/concepts/points), [Templates](https://docs.virtax.dev/build/templates) |
| No automatic sleep, hibernation called off, waking hosts | [Hibernate and wake](https://docs.virtax.dev/build/hibernate) |
| Networks, rules by address, 32 at most, unmatched traffic allowed | [Networks](https://docs.virtax.dev/concepts/networks), [Isolate machines](https://docs.virtax.dev/build/isolate) |
| Rules of a machine made from a point | [`fork.ts`](https://github.com/boxd-sh/virtax/blob/5e2917f3/sdk/typescript/examples/fork.ts), and [`apply.rs`](https://github.com/boxd-sh/virtax/blob/5e2917f3/cluster/src/apply.rs) for newer cluster rules |
| Host services pass the rules, `WhoIs`, hooks and their time limits | [Services](https://docs.virtax.dev/setup/services) |
| Secrets are inside the machine and in its points | [Secrets](https://docs.virtax.dev/build/secrets) |
| No idempotency key, `OutcomeUnknown`, keys | [Control API](https://docs.virtax.dev/reference/api) |
| Names not unique, limits on labels | [`words.rs`](https://github.com/boxd-sh/virtax/blob/5e2917f3/cli/src/words.rs), [`apply.rs`](https://github.com/boxd-sh/virtax/blob/5e2917f3/cluster/src/apply.rs) |
| Kept commands: joining again, names in use, 4 MiB kept | [`inside.proto`](https://github.com/boxd-sh/virtax/blob/5e2917f3/control/api/proto/virtax/control/inside.proto), [`exec.rs`](https://github.com/boxd-sh/virtax/blob/5e2917f3/guest/init/src/exec.rs) |
| Attaching refused on arm64 (`NoPlugThere`) | [`model.proto`](https://github.com/boxd-sh/virtax/blob/5e2917f3/machine/proto/virtax/machine/model.proto) |
| One server: one copy of each disk, one worker, reserves | [One server](https://docs.virtax.dev/setup/install/one-server), [example file](https://github.com/boxd-sh/virtax/blob/5e2917f3/installer/single-node.example.toml) |
| Up to 2 GiB of unsaved writes, writes that wait | [Disks](https://docs.virtax.dev/concepts/disks), [Storage](https://docs.virtax.dev/internals/storage) |
| A failed worker, and what restarts | [Worker failure](https://docs.virtax.dev/setup/worker-failure) |
| Memory promised twice over, choice of worker | [Placement and memory](https://docs.virtax.dev/internals/placement-and-memory) |
| Machines kept from the servers | [Node guard](https://docs.virtax.dev/internals/node-guard) |
| Upgrades with one worker | [Upgrades](https://docs.virtax.dev/setup/upgrades) |
| Control state backup | [Backups](https://docs.virtax.dev/setup/backups) |
| Workers have no working `node:http2` | [Cloudflare's list of Node.js modules](https://developers.cloudflare.com/workers/runtime-apis/nodejs/) |
| Speeds | [Performance](https://docs.virtax.dev/internals/performance) |
| License, roadmap (sandbox, roles, graphics cards) | [README](https://github.com/boxd-sh/virtax/blob/5e2917f3/README.md) |
| Hourly report | [Licenses](https://docs.virtax.dev/setup/licenses) |
| boxd hosted | [Resources](https://docs.boxd.sh/guides/resources), [Sleep](https://docs.boxd.sh/guides/suspend-resume), [Outgoing traffic](https://docs.boxd.sh/guides/egress), [Agentic SaaS](https://docs.boxd.sh/use-cases/agentic-saas), [Disks](https://docs.boxd.sh/guides/disks), [Snapshots](https://docs.boxd.sh/guides/snapshots), [Proxies](https://docs.boxd.sh/guides/proxies), [Proto](https://docs.boxd.sh/reference/grpc-proto) |

**Assumed, and who tests it**

| Assumption | Ticket |
| --- | --- |
| A network for each computer scales to hundreds on one server. The documentation gives no limit | C21 |
| The gateway address works from a machine that is allowed nothing out | C21 |
| Machines run on while a single control node restarts | C21 |
| Finding things by label right after a lost answer is reliable | C05 on the fake, C21 for real |
| Two machines from one point show no shared identity after the room agent has run | C07, C21 |
| Sizes, speeds, and how many computers fit | C21 |
