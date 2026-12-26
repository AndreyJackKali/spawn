# An owner's own Monid account (M29)

Spawn issue: [#1150](https://github.com/Spawn-Backrooms/spawn/issues/1150). Code: [`monid-owner-accounts.ts`](../agents/backroom-runtime/src/monid-owner-accounts.ts). Optional: platform-managed tools do not need it.

**Not connected to anything.** Monid has given no OAuth client, and nobody has signed in with this code.

## Connecting

1. `begin()` gives the link to send the owner to. It uses a one-time state and PKCE, and lasts ten minutes.
2. `finish()` works once, for the person who began. The host exchanges the code and stores the tokens.
3. `choose()` fixes the workspace. Another workspace is another account.
4. `setRoom()` adds one room at a time.

**Connecting turns nothing on.** No room is added. Each run still needs the room's own permission, budget and approval.

## What the owner grants

We ask for `openid`, `offline_access` and `user:org:read`. We do not ask for a name or an email address. A token with more than this is refused and deleted.

**Tell the owner this before they connect: Monid lists no OAuth permission for tools only.** Its documentation does not say what else a token can reach in the workspace. Our code reaches only the paths for finding, running, reading and stopping tools, but the token itself may do more. An API key limited to `runs:*` and `tenants:create` is narrower, if Prism prefers that.

`offline_access` lets a run be followed while the owner is away. The view says so as `unattended`.

## When something changes

| What | Then |
| --- | --- |
| The token is about to end | It is renewed once for everyone waiting, and the old one is deleted |
| The renewal is unclear | Nothing changes. Try again |
| Monid revoked it, or it now belongs to someone else | New runs stop and the token is deleted. The owner must reconnect |
| The owner reconnects | Only the same person and workspace. Paid runs keep their identity |
| The room gets another owner | The host calls `roomChangedOwner()`. The account stops paying for that room |
| Disconnect, when finished | New runs stop. The alarm deletes the token once paid runs are finished and billed |
| Disconnect now | The token is deleted at once. Open runs keep their money held until the owner reconnects |

**A token that is no longer used is written down before it is deleted.** If the deletion fails, or the host stops, it is tried again after 1 minute and then twice as long each time, up to every hour, until the host says it is gone. `disconnect()` returns `tokenDeleted`, so nobody is told too early.

## Who pays

`costsByPayer()` gives the owner's costs and the platform's costs as two results. Nothing adds them.

## The host supplies

- The token exchange, the check of the identity token, the store and the `Authorization` header.
- An alarm that calls `tick()` at `nextWakeMs()`. It finishes disconnects, looking every 5 minutes, and repeats failed deletions.
- A `forget()` that succeeds for a token that is already gone.
- The room authority: use `allows()` there and in the store's `startsAllowed`.

Tokens never reach this package.

## What Prism must do first

1. Ask Monid for an OAuth client (support@monid.ai) with SPAWN's own callback address.
2. Put the client ID and secret in the private host's secret store. Suggested names: `MONID_OAUTH_CLIENT_ID` and `MONID_OAUTH_CLIENT_SECRET`.
3. Connect one test workspace and run one small search. Its cost is that search's own price, often under one cent, by Monid's own description.

## Not done

- The client, the callback page and the consent screen.
- A real sign-in, renewal, revocation or run.
- Monid's discovery document could not be read, because `api.monid.ai` is not reachable from the build environment. The host must take the exact addresses from it.
