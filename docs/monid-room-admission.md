# Monid room admission (M03)

Spawn issue: [#1124](https://github.com/Spawn-Backrooms/spawn/issues/1124). Builds on M01 ([contracts](monid-capability-contracts.md)) and M02 ([adapter and registry](monid-http-adapter.md)).
Implementation: `agents/backroom-runtime/src/monid-admission.ts`. Tests: `agents/backroom-runtime/tests/monid-admission.test.ts`.

`MonidAdmissionGate` stands between a room and the M02 adapter. It is not mounted anywhere. It does nothing until a host supplies every port below, and a room still needs an enabled binding to an independently reviewed route.

## Who decides what

| Fact | Comes from | Never from |
| --- | --- | --- |
| Owner, actor, installation, entry point | The host's authenticated session (`MonidPrincipal`) | Tool arguments |
| Room, stage, assignment, granted operations and effects, data classes | `MonidAuthorityPort`, read live | The model or a stored admission |
| Workspace, account, payer, credential handle | The authority record | Tool arguments |
| `X-Monid-Tenant` | Derived by `deriveMonidTenant` from owner, account and room | Anyone; there is no field for it |
| Route, price bound, effects | M01 route and binding, matched to the stored M02 review | The proposal |
| What may leave the room | `MonidDisclosurePort`, on the exact outgoing payload | A caller's description of the payload |

A request may carry only `operation`, `operationId`, `roomId`, `stageId`, `workflowRevision`, and the query, endpoint or route with its input. A run may also carry `attempt`, which defaults to 0. Any other field is refused with `MONID_REQUEST_INVALID`.

Native agents and connected agents call the same methods. Only `principal.entry` differs, and it must match the authority record.

## Order of checks for a run

1. `admit` reads authority, checks everything, and returns an admission: the request plus one digest of the authority facts and one of the exact provider request. It opens no credential and sends nothing.
2. `run` repeats every check. A stored admission can only cause a refusal, never a permission.
3. The host opens the credential and the worst-case cost is reserved ([spending limits](monid-spending-limits.md)). Both take time, so every check is repeated.
4. The disclosure review also takes time, so authority is read once more. This is the last read.
5. `MonidOriginalPort.claim` stores the exact request. **The host must compare `authorityDigest` with current authority inside the same transaction that records the claim**, move the reservation from held to claimed, and grant one claim per operation attempt. `MonidOriginalStore` does this when the host gives it a synchronous authority check on the same database ([exact attempts](monid-exact-attempts.md)).
6. The request is sent. Nothing is awaited between a granted claim and the send.
7. The outcome is stored before it is returned.

A revocation, reassignment, workflow change, route change, payer change or credential replacement at any of these points stops the run and gives the reservation back. Discovery and inspection use the same steps without a claim, because they are free and have no effect to duplicate.

## Credentials

The host's store returns a transport that already authenticates. This package sees an opaque `credential-ref:<32 hex>` handle, an audit reference and the credential's scope, never the secret. The scope must match the workspace and account, and the tenant when the credential has one. A workspace credential can reach every tenant, so the derived tenant header is always sent, and no method lists tenants or runs.

A credential must be opened for the purpose in hand (`discover`, `inspect`, `run`, `read-run`, `stop`). The host maps these to provider scopes and should issue the narrowest it can.

Refusals carry a stable code, an HTTP status and a retry delay. Provider messages, transport messages and causes are dropped because they can contain keys or room content. Results omit the raw provider payload.

## Export policy

The M01 profile's `exportPolicy.allowedDestinations` must name every recipient. For a run that is both `api.monid.ai` and the upstream provider, which reads the input. An account that sends somewhere else names that address in `credentials.recipientOf()`, and it takes the place of `api.monid.ai` in this rule and in the review. Its lease must name the same address, or nothing is sent. The default profile names none, so it exports nothing.

The disclosure port classifies the payload and names the room sources it came from. The gate requires that:

- the review is of this exact payload, by digest;
- every data class is granted by current authority;
- every source is in the stage's `exportSelectors`, and any non-public payload names at least one;
- the observed plan covers each recipient with those data classes;
- `checkDisclosurePlan` matches the plan to current qualified evidence.

The gate checks the classification it is given. Whether the host classified room text correctly is the host's responsibility.

## Work already dispatched

`readRun` and `requestStop` use the scope retained with the original, so they work after revocation. They take an original id, not a run id or tenant, and reach only that original's run. A rotated credential is accepted for the same workspace and account. They cannot start anything.

Reading needs `authorizeReconciliation`, checked again after the provider answers. `accounting` shows status and cost; `result` also shows output. An original with no provider run id is refused with `MONID_RUN_IDENTITY_UNKNOWN`: it is unknown, not failed. `recover` is the only way to look for it, and it needs current authority.

Stopping needs `authorizeStop`, which is a separate answer: a person who may see status and cost may not therefore end the run, and one who may stop it may not therefore read it.

`requestStop` reports that a stop was requested. Only a later `STOPPED` from `readRun` confirms one.

`fetchArtifact` checks an artifact host against current authority and export policy, then calls the host's fetcher with no Monid credential. The host fetcher must refuse redirects and private addresses after DNS. The gate does not prove that the URL came from this run's output; M08 owns that.

## What the host must supply

| Port | Live state owner |
| --- | --- |
| `authority` | Rooms, installations, assignments, grants |
| `credentials` | Protected credential store and authenticated Monid transport |
| `disclosure` | Payload classification and qualified destination evidence |
| `originals` | Durable originals, with the transaction described above |
| `replays` | Reviewed evidence that an endpoint can be asked again with the same key |
| `registry` | The M02 registry with a trusted review verifier |
| `budget` | The live budget owner |
| `costBounds` | Reviewed cost bounds, one per endpoint |

These live outside this repository. The issue calls for an authorized maintainer handoff.

## What is and is not proven

Proven on synthetic fixtures: the authorization matrix for both entry points, changes at each await point, one send per admission, redaction, and read-back after revocation.

Not proven:

- No live Monid call has been made, and no host has mounted this gate.
- The `X-Monid-Tenant` name comes from issue #1124. Checked against Monid's API reference on 2026-12-22: the derived value, `spawn-` plus 40 hex characters, fits the accepted format. Monid creates the tenant on the first run, so the platform's key needs `tenants:create` as well as `runs:create`, `runs:get` and `runs:update`. No live call has shown this.
- The connected-agent scopes in `agents/mcp-contract` have none for running a paid tool. The host resolves granted operations today; M10 must decide the scope.
- A review covers one effect class, so a route that claims more than one is refused even though M01 allows it.
- The one-send guard and the wire-digest check inside the transport are a second layer. No public method reaches them with a bad request, so no test exercises them.
