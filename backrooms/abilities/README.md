# Abilities

What each of the 111 catalogue Backrooms can do once it has a computer: its sub-agents, the tools each one has, what runs on the computer, what comes from a model or a service, and one first task that shows it.

**All of it is a proposal, and none of it is switched on.** A profile gives a room nothing by itself. Its owner still allows its computer, its sites and its work.

| File | Says |
| --- | --- |
| [`rooms.md`](rooms.md) | Every Backroom, to read |
| [`abilities.v1.json`](abilities.v1.json) | The same, for programs |
| `check.mjs` | Checks the profiles against the catalogue and the [tool sets](../toolsets/README.md), and writes `rooms.md` |

## Where a profile comes from

- **The job, the steps and the people** come from the [catalogue](../../protocol/catalogue/backroom-manifests.v1.json) and stay there. A profile names the digest of the definition that it was written for, so a changed definition fails the check until someone reads it again.
- **100 Backrooms have a blueprint** (`"guide": "blueprint"`). Their sub-agents are the roles that the blueprint gives to agents, and each got the tools that its steps need.
- **A person's step stays a person's.** Where a blueprint has someone clear a case, choose, measure, approve or start a season, the profile gives that to no sub-agent, and the first task takes it as supplied.
- **11 have a job of their own** (`"guide": "own"`). Their sub-agents are written here from their own definition.

## Tools

Every sub-agent has files on the room's computer and a model that writes. The others are given one by one:

- **On the computer.** Each names the tool set that holds it. A room gets the smallest set that holds all of its tools.
- **From a model or a service.** Searching the web, making a new picture or video, a live avatar and sending a change to a repository are not on the computer. A room has one of these only if its definition declares it.

## Sites

A room's computer reaches the sites named in its profile and nothing else. Most name none, because their material is supplied or comes through web search. A Backroom that works on people's own records (`"personal": true`) names none at all. The owner can add a site when a job needs it.

Files that somebody deletes in a computer stay in its [saved copies](../../docs/backroom-computers.md#files-and-saved-copies): the last three, and one a week for four weeks. A room that keeps personal entries, such as LOOPBACK-69, says so.

## Change one

Change `abilities.v1.json`, then:

```sh
node backrooms/abilities/check.mjs --write
node --test backrooms/abilities/check.test.mjs
```
