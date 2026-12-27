# Room screens: seeing what a Backroom's computer does

A room has a screen that shows its [computer](backroom-computers.md) at work: the command that runs, what it writes, files as they change, and who is working. You fly up to it in Lattice and read it, or open it on the Backroom's page.

**It only shows.** No key, click or word goes from a screen to a computer.

**State:** the feed, the rules and both screens are built and pass with a stand-in computer. No real server ran them, and hosted SPAWN doesn't use them yet.

- [What it shows](#what-it-shows)
- [Who sees it](#who-sees-it)
- [How keys stay off it](#how-keys-stay-off-it)
- [The feed](#the-feed)
- [The screen in a room and on a page](#the-screen-in-a-room-and-on-a-page)
- [What hosted SPAWN adds](#what-hosted-spawn-adds)
- [Try it](#try-it)
- [Tests](#tests)

## What it shows

| Part | What | From |
| --- | --- | --- |
| Command | All its words, as a shell takes them. After a restart of the host, the first one and `…` | The host's memory. The words are never written down |
| Output | The last 40 lines, 160 letters each, without colours | The host's journal |
| Who | The agent's name, as SPAWN knows it | The record of who asked |
| How it goes | Running and for how long, or how it ended | The journal |
| Files | The last 12 that were added, changed or removed, each once: name and size, never what is in them | A look at names, every 5 seconds while somebody watches |
| Picture | What a program with a window or a browser shows | `/run/spawn-screen/picture.png` or `.jpg`, up to 256 KB and 2,048 on a side |

Up to four commands run at once. The newest is shown in full and the others by name. When none runs, the last one stays with how it ended.

**A quiet computer says so.** Asleep, turned off, saved, waking up, waiting for its server: each has its own words and the time since. A screen that lost its feed never goes on as if it were live.

**A stand-in says so too.** When no real computer is behind a screen, `STAND-IN COMPUTER` is part of the picture itself, so no capture is without it.

A picture needs a program in the tool set that writes that file. No tool set has one yet.

## Who sees it

The owner of a room always sees its screen. A visitor sees one only if the owner turned it on. **It is off until then.**

| The owner chose | A visitor sees |
| --- | --- |
| `off` | Nothing. It looks the same as in a room that never had a screen |
| `activity` | That an agent works, the kind of program from a fixed list, for how long, and how many files of which kind changed |
| `output` | The same, and the output of the commands that the owner picked, 30 seconds later |

- **A private room and a room that holds personal details have no screen for visitors**, whatever was chosen. The room's profile says which rooms hold them. A room without a profile counts as one.
- **The choice belongs to one room and to the owner who made it.** For another room or the next owner it is off.
- **Any change counts at once.** What waited for its 30 seconds is thrown away. Whoever may not look any more is let go.
- Pictures, names of files and words of other commands are the owner's alone.
- **SPAWN's records decide, again for every view.** Whoever may not look gets one word, `off`, which is the same as for a room without a computer.
- **A room that changes hands** lets its old owner go at once.
- **When the records can't be read,** a newcomer gets nothing. After 10 seconds the owner's screen goes dark until they are back, and visitors are let go.

A new owner gets the computer with everything in it, so its screen may begin with the last command of the owner before.

### How a command counts as picked

Never by how its words look. SPAWN starts every command, so SPAWN knows.

1. The owner picks a command: its words one by one, and its folder. Words that can't be looked through for keys are refused, since visitors read them. `npm test` in `app` is another one than `npm test`, and so is `npm test -- --verbose`.
2. Before SPAWN sends a command to a host, `startedPick` compares the very words and folder with the picks. If they fit, a record is written: the command's id, the owner, the pick, and the digest of what is sent.
3. The host writes the same digest down with the command. It has it after a restart too.
4. Output shows only if there is one record for that id, its digest is the host's, its owner is the owner of now, and its pick is still on the list.

What isn't known shows nothing. A command that began before it was picked stays hidden.

**One thing like a key hides all of a command's output from visitors**, also when it has scrolled away or comes later: the host goes through everything that the command wrote, 32 KB a second. Until it has, or if a line is too long to look through, nothing shows. For visitors it also looks for twelve words in a row from the 2,048 of the wallets' standard list, however they are set out. A phrase in another language, or with other words in between, isn't found. The last line is held back while it isn't finished.

**A pick trusts the agents of the room.** They can change what `npm test` runs, and what a picked command prints is the owner's to judge. The owner's switch has to say so: *"Visitors read what this prints, 30 seconds later. Your agents can change what it runs."*

## How keys stay off it

An owner may film the screen or show it to somebody. So keys are kept off it for them too, in this order:

1. **A computer has no keys.** They are added on the way out by the [gateway](backroom-computers.md#isolation-keys-and-identity) and are never in the machine. Nobody types into a computer either: a command takes its words when it starts and nothing after that.
2. **A net.** Lines that look like a key are taken out on the server, before anything leaves it. It knows the forms of many services, wallet keys, key files and seed phrases. A transaction's hash or signature looks the same as a wallet's key, so it is hidden with them. Files that are there to hold keys, and all whose names begin with a dot, aren't named.

**The net has holes.** A key in a form that nobody thought of goes through, such as one in pieces. A seed phrase is found in one row or with its words numbered. On the owner's screen, one word on each line, rows of four or six words, capitals and JSON on several lines go through. No pattern knows a private sentence.

**A command can't pass for another one.** A letter in its words that could move, colour or hide what is around it is written out, such as `\x08`, and never carried out.

Output is text by strangers. It is drawn on a canvas or set as plain text, and never as markup. Control codes, hidden letters and letters that turn the direction of a line are gone before it leaves the server. A picture is passed on only as PNG or JPEG, and nothing looks for keys in it.

## The feed

```mermaid
flowchart LR
  M["Computer"] -->|"names of files,<br/>a picture"| H["Host<br/>its journal"]
  H -->|"signed, read only"| R["Relay in SPAWN<br/>one look for a room"]
  R -->|"owner's view"| O["Owner"]
  R -->|"visitor's view, later"| V["Visitors"]
```

- **It wakes nothing.** The host answers from its journal, and a look doesn't count as use, so a watched computer falls asleep like any other. While SPAWN's record says that a computer sleeps, its server isn't even asked.
- **It costs little.** Many viewers share one look. Nobody watching means none. A look waits up to 10 seconds for something new, and there is at most one a second.
- **It goes one way.** Browsers get `text/event-stream`, which can only be listened to.
- **It has limits:** 20 places for an owner in a room and 50 for visitors, 500 of each in all, an hour before it asks "Still watching?", 24 KB of output looked at, two looks at once for a computer. A viewer on a slow line gets the newest view next, not a queue.
- **A server that doesn't answer** shows as that, with the time of the last word from it, and is asked less and less often.

| Call to the host | Answers |
| --- | --- |
| `GET /v1/computers/{id}/screen?after=&wait=` | One `spawn.room-screen.v1` frame, once its `mark` isn't `after` any more |
| `GET /v1/computers/{id}/screen/picture/{sha256}` | The picture that a frame named |

Both are signed like every other call. A frame never goes to a browser as it is: `ownerView` and `visitorView` are the only ways from one to the other.

## The screen in a room and on a page

[`lattice/screen/`](../lattice/screen/README.md) has both. They share the words, so they always say the same.

- **In a room:** a surface that gives its own light, on whatever three.js the world already has. From far away it says the room, the state and the last line in large letters. Near enough to read, it shows everything. It listens within 14 metres and draws only what changed.
- **On a page or in the phone:** real text, for screen readers, selecting and larger letters.

Both take the colours of the place they are in.

## What hosted SPAWN adds

First the host has to be told of it. In `services/computer-host/src/main.ts`, `new Commands(host)` becomes `new ShownCommands(host)`, a `new Screen(host, commands)` stands beside it, and `screenRoutes(screen)` joins the routes. That waits until the open changes to that file are in.

None of the rest is in the public repository, because it touches sign-in, records and the hosted world:

1. **The relay beside the room's records**, as one object for each room, with `source` reading its owner and its computer. It calls `changed(room)` whenever one of them changes.
2. **A route for the feed.** It settles who asks, by their session and never by what they say, before it calls `screenStream`. An owner's page gets a ticket that is good once and for a minute, because an `EventSource` sends no header.
3. **The screen placed in each room.** A room that is left and kept has to call `pause()`.
4. **For visitors:** a place for the choice, `readVisitorSetting`, one for each room, with a `revision` that goes up, and the switch and list on the owner's page. A table for the records of `startedPick`, written before a command is sent and never changed. `source` gives both, with whether the room is private or personal. Their feed is `visitorStream`.
5. **A switch for all of it**, off at first, and one more for visitors.

## Try it

A room and a page with a stand-in computer, on your own machine. It needs Node.js 24 and a folder with three.js, such as the `build` folder of its npm package:

```sh
node lattice/screen/demo/serve.ts <folder with three.module.js>
```

The host, its signed API, the relay and both screens are the real code. The computer isn't: one program runs in it, a season of games from a seed.

## Tests

| What | Where |
| --- | --- |
| Lines, keys, words, who sees it, the relay | `protocol/spawn-backend/tests/room-computer-screen.node.test.mjs` |
| What visitors get, and what they never do | `protocol/spawn-backend/tests/room-computer-screen-visitors.node.test.mjs` |
| The host's side: no use, no wake, files, pictures, limits | `services/computer-host/tests/screen.test.ts` |
| Words, drawing, the feed in a browser, coming near and leaving | `lattice/screen/screen.test.mjs` |
| All of it in a real Chrome, with pictures | `lattice/screen/demo/look.ts`, in the `room-screen` check |

**Not shown by any of them:** a real server, a real tool set's picture, the hosted world's own rooms, how it runs on a phone's graphics chip, and hosted SPAWN's sign-in.
