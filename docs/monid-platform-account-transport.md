# Monid platform account: bounded host HTTP transport

The account-based route is the first candidate for the Monid room pilot. This
increment supplies the missing host-side HTTP transport for the
[adapter](monid-http-adapter.md). **It is dormant source**, not a registered
credential, enabled room route, provider qualification, or production deployment.
It makes no provider calls while testing.

## Integration boundary

`createMonidPlatformAccountTransport` in
`agents/backroom-runtime/src/monid-platform-account-transport.ts` implements
`MonidTransport`. Construct one for each already-authorized
`MonidCredentialPort.open` lease. The host supplies the current, protected
platform account key by credential reference, the trusted Fetch implementation,
the lease purpose, and the tenant derived by existing admission. The credential
reference, purpose and tenant are fixed at construction. The transport never
accepts an API key, workspace selector, redirect target or origin from a room
tool input. The existing admission gate, independent endpoint review, budget,
original journal, billing desk, and room/owner grants remain authoritative.

| Purpose | Exactly permitted request |
| --- | --- |
| discover | POST /v1/discover/endpoints |
| inspect | POST /v1/inspect |
| run | POST /v1/run, original idempotency key required |
| read-run | GET /v1/runs/{ULID} |
| stop | POST /v1/runs/{ULID}/stop |

The origin is exactly https://api.monid.ai. A Location-free upstream 3xx
start reply can reach the canonical run-envelope parser; Location-bearing
responses or redirects on any non-start purpose are refused. No arbitrary URLs, alternate
providers, path/query injection, cookies, ambient browser credentials,
redirect following, retries, or caller-supplied authorization headers.
The wire snapshot admits only plain JSON data with own enumerable string keys, no
accessors, sparse arrays, hidden properties or non-JSON values. Original
idempotency keys are refused if Fetch would trim their whitespace.
One lease allows one attempted invocation, reserved before inspecting request
data, including an invalid or reentrant invocation. A retry or retained query uses a new
authorized lease through the existing original/reconciliation flow.

The request is capped at 128 KiB, with cumulative UTF-8 charges for every
string/key occurrence during the snapshot, and a final serialized-byte check. JSON responses are bounded at 1 MiB of
actual streamed data (or a smaller configured limit). Declared lengths,
UTF-8 and JSON media type are checked; only the status, body and bounded
Retry-After header are passed back to the adapter. The deadline spans
credential lookup, Fetch and body reading, with an AbortSignal; a credential
arriving after expiry cannot trigger late dispatch. This transport does not
interpret a remote status as evidence that no work ran. In particular, the
[run response classifier](monid-http-adapter.md) must distinguish upstream
COMPLETED errors from gateway refusal before admitting a retry. Transport
errors use stable codes without provider text or attached HTTP status.

## Qualification and release

From the backroom-runtime package, `npm ci --ignore-scripts`, then:

```sh
node --test tests/monid-platform-account-transport.test.ts
npm run check:types
```

The suite uses synthetic keys and injected Fetch. It runs the actual
admission gate with a SQLite original and budget, and verifies that an
acknowledged original remains held for reconciliation and is read after
restart without another start. The transport tests exercise confinement,
headers, byte bounds, timeout and ambiguous failures. They do not demonstrate
Cloudflare-mounted or hosted Monid execution.

Before the first production trial, port the reviewed public increment into
the authoritative private runtime; mount this transport on the dedicated
platform-account credential resolver with the actual same-origin host
authority. Qualify its real Worker transport, key scope and project/tenant
isolation; review the exact provider endpoint and billing contract; run the
[ten rollout journeys](monid-rollout.md) in fixtures and on the mounted host.
A human must separately approve the limited room, endpoint, expiry and
liability before any authorized live-provider proof. Do not turn anything on
merely because these tests pass. Owner OAuth, x402, and persistent resource
routes have separate qualifications and are not enabled here.
