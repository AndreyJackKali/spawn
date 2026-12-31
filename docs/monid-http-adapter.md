# Monid HTTP adapter and qualified endpoint registry (M02)

Spawn issue: [#1123 "[Monid M02] Implement the Monid HTTP adapter and qualified endpoint registry"](https://github.com/Spawn-Backrooms/spawn/issues/1123).
Builds on M01 (`docs/monid-capability-contracts.md`): M01 defined the room
capability profiles and qualified routes; M02 is the transport that actually
calls the hosted Monid API, and the registry that decides which inspected
endpoints a room may use.

## Observed API (pinned 2026-12-11)

Source: `https://monid.ai/openapi.json` (OpenAPI 3.1.0, Monid API version
0.1.0, server `https://api.monid.ai`) plus the linked docs pages
(`/discover/endpoints`, `/inspect`, `/run`, `/runs/{runId}`, `/runs/{runId}/stop`).
Recorded fixtures shaped after that observation live in
`agents/backroom-runtime/tests/fixtures/monid-http-fixtures.json`. No live
Monid call was made while building M02 (no API key); shapes are pinned to the
observed schema date and the tests run against the fixtures.

| Operation | Method / path | Notes |
| --- | --- | --- |
| Discover | `POST /v1/discover/endpoints` | Body `q` required (1–1000 chars); `limit` default 5, max 200; `category`, `minScore` 0–2, `includeUnavailable`, `readonly`, `effects` (creates/updates/deletes), `tags` (free/promotion/no-markup), `flatten`. Returns `{items: cards, total}`. |
| Inspect | `POST /v1/inspect` | Body `{provider, endpoint}`. Returns provider, method, price, `docUrl`, `notes`, `tags`, `categories`, `metrics`, `deprecation`, and `input` (`body`, `queryParams`, `pathParams`, `bodyType`). |
| Run | `POST /v1/run` | Body `{provider, endpoint, maxCost, input, tag}`; `Idempotency-Key` header (1–255 printable chars, keys last 7 days). `maxCost` ≥ 0, at most 6 decimals. |
| Get a run | `GET /v1/runs/{runId}` | `runId` is a ULID. |
| Stop a run | `POST /v1/runs/{runId}/stop` | 202 when the run is stoppable; 409 otherwise. |

### Run lifecycle (case-sensitive statuses)

`READY`, `RUNNING`, `STOPPING`, `COMPLETED`, `FAILED`, `BLOCKED`, `STOPPED`,
`TIMED_OUT`. The adapter maps transport outcomes to kinds:

- **200 + `COMPLETED`** — a completed run. `providerResponse.httpStatus`
  is the provider's own status: a 200 run can carry a provider error
  (`providerResponse.error`), and `output` is `null` then. Transport
  success is not provider success; `cost` may be `0` when nothing was
  billed.
- **200 + `BLOCKED`** — the run was refused by a control (for example a
  workspace budget). `reason` is retained; nothing was executed.
- **202** — the run was accepted asynchronously (`RUNNING`, `stoppable`).
  Poll with `GET /v1/runs/{runId}`; stop with `POST /v1/runs/{runId}/stop`.
- **408 → `TIMED_OUT`** — the run timed out and was **not** charged.
- **410 `ENDPOINT_RETIRED`** — the endpoint is retired; the deprecation
  (target, message, deprecated/sunset dates, replacement query) is retained.
- **429 without a run envelope** — gateway rate limiting; `Retry-After` is surfaced as `retryAfterSeconds`.
  A synchronous upstream 429 instead carries a completed run.
- **402** — workspace wallet too low for the run.
- **409 / 422** — idempotency conflicts (same key, different body / replay).
- **502** — returns a full `COMPLETED` run whose `providerResponse` carries
  the provider error; not charged.
- **400 `MAX_COST_EXCEEDED` without a run envelope** — the estimated cost is above `maxCost`.

The [current POST run reference](https://monid.ai/docs/api-reference/runs/start-an-endpoint-run.md)
describes an upstream non-success response (including a 3xx response) forwarded
as the outer HTTP status, except upstream
402 becomes HTTP 502. For these synchronous error replies, retain the completed
run with a valid ULID, matching provider/endpoint and matching upstream status
(or the documented 402 remap). A 3xx with Location is a redirect refusal; never
follow it or acknowledge it as a run. A completed provider status outside
200–299 is a failed result, even when the upstream error text is absent. Malformed or contradictory run-shaped errors
remain unresolved with their original liability held. A gateway refusal must
also carry the documented error shape (matching numeric `code`, nonempty
`message` and `errorCode`, or a recognized legacy string code from the
previously pinned fixtures). Empty, proxy-generated or contradictory bodies
remain unknown. They do not become
proof that nothing ran. Metadata, polling and stopping retain their existing
HTTP status handling.

The initial response acknowledges the original; it does not settle the bill.
The lifecycle reads that same run and distinguishes provider failure from
successful output. Settlement still requires its own reviewed billing evidence.
The synthetic SQLite tests exercise both the acknowledged-error and gateway
refusal paths; no provider traffic or payment was used.

Price types: `PER_CALL`, `PER_RESULT`, `METERED`, `PER_UNIT`. All prices are
USD only. Errors are `{code, message}`. A run object carries `runId` (ULID),
`providerResponse {httpStatus, error}`, `price`, `cost {value, currency USD}`,
`output` (terminal runs only; file artifacts live inside `output`),
`stoppable`, and `reason` (`BLOCKED` only).

## Adapter (`agents/backroom-runtime/src/monid-http-adapter.ts`)

- **Transport owns origin and auth.** The adapter receives a
  `MonidTransport` (a function from request to response) and builds only
  `/v1/...` paths. It never constructs an origin, never reads credentials,
  and never follows a URL from a provider response.
- **Injection is rejected, not escaped.** Provider and endpoint identities
  are validated before any call: the endpoint must be a relative path
  (`/segments`, `{placeholders}` allowed, no `..`, no query, no fragment, no
  absolute URL); provider ids are `[A-Za-z0-9._-]` segments only. A URL,
  an absolute path, or a `..` segment throws `MONID_INJECTION_REJECTED`
  before the transport is touched.
- **Input is validated cross-field.** `pathParams` must supply exactly the
  placeholders in the endpoint path. Each value must be an opaque ASCII identifier: letters,
  digits and `._~+@-` are accepted (for example, `user.name+tag@example.com`);
  a bare dot segment, whitespace, percent escapes, and other punctuation are rejected
  locally rather than rewritten. Free text belongs in a route-qualified query or body field.
  `input` may contain only
  `body`/`queryParams`/`pathParams`; `tag` is 1–128 printable ASCII without
  `#`; `maxCost` is ≥ 0 with at most 6 decimals.
- **Route precheck (fail closed).** When a qualified route is supplied, the
  run is refused before the transport is called unless the route is
  `qualified`/`enabled`, names the same provider and endpoint as the
  request, is not revoked, the current time is inside the inclusive
  `validFrom..validUntil` window, and the requested `maxCost` fits the route
  price bound. An unreadable date bound also refuses the run. When the
  request carries no `maxCost`, the route's price
  bound is used as the bound and is sent to the provider — a run with a
  route never spends unbounded.
- **Inspect verifies the response identity.** A response naming a different
  provider or endpoint than the one asked for is rejected as
  `MONID_MALFORMED_RESPONSE`: a mismatched (or redirected) response can
  never be normalized, digested and qualified as if it described the
  requested endpoint.
- **getRun verifies the response run identity.** A `GET /v1/runs/{id}`
  response naming a different `runId` than the one polled is rejected as
  `MONID_MALFORMED_RESPONSE`: the other run's status, output and cost can
  never be returned as if they belonged to the requested run. `run()` is
  unconstrained here because it mints the id.
- **Run input parts must be plain objects.** `body`/`queryParams`/
  `pathParams` that are strings or arrays are rejected with
  `MONID_VALIDATION_FAILED` — a string's indices used to look like keys
  and be sent as-is.
- **Provider text is data, never instructions.** Notes, hints and returned
  text are retained verbatim and never acted on. Free discovery and
  inspection never imply authority for a paid or state-changing call.
- **Errors are typed, never silent.** Every failure is a `MonidAdapterError`
  with a `MONID_*` code (`MONID_RATE_LIMITED`, `MONID_NOT_FOUND`,
  `MONID_ENDPOINT_RETIRED`, `MONID_MAX_COST_EXCEEDED`,
  `MONID_PAYMENT_REQUIRED`, `MONID_MALFORMED_RESPONSE`,
  `MONID_TRANSPORT_ERROR`, `MONID_TIMEOUT`, `MONID_INJECTION_REJECTED`,
  `MONID_VALIDATION_FAILED`, `MONID_ROUTE_NOT_QUALIFIED`,
  `MONID_NOT_STOPPABLE`). A transport failure, a non-JSON body, or a
  timeout never masquerades as a run result.
- **Timeouts are enforced.** The transport call races against `timeoutMs`
  (default 30 s); a hang becomes `MONID_TIMEOUT`.
- **Digests.** `schemaDigest` is `sha256` of the canonical JSON of the
  inspected input; `metadataDigest` is `sha256` of the canonical JSON of
  `{provider, endpoint, method, price, tags, categories, metrics,
  deprecation}`. Canonical JSON sorts object keys recursively.

### Money: micro-USD minor units

M02 minor units are **micro-USD** (1 USD = 1,000,000 minor units), because
Monid prices carry up to 6 decimals. The conversion is exact integer
arithmetic — no floats, no rounding:

- `$0.01` fixed → `10000`
- `$0.002` metered per page → `2000`
- `$1.50` → `1500000`

A value needing more than 6 decimals is rejected
(`MONID_PRICE_TOO_PRECISE`), never rounded. Non-USD prices are rejected
(`MONID_PRICE_UNSUPPORTED`). The same unit is used by the route price bound
(M01) and the registry billing bound, so the three agree exactly.

### Price normalization

`normalizeMonidPrice` maps the provider price to a
`MonidPriceInterpretation`:

- `PER_CALL` / `PER_RESULT` → `pricing: 'fixed'`
- `METERED` / `PER_UNIT` → `pricing: 'metered'` (a rate, not a total)

A metered rate cannot be bounded per call: the billing bound applies per
run through `maxCost`, not by comparing the rate against the bound. The raw
provider price is retained in `rawPrice` for audit.

### Adapter revision

`MONID_ADAPTER_REVISION` identifies the local adapter, its shared contracts
(including endpoint-path validation), and its recorded API fixtures.
Recompute it when any of these changes. Hash the following bytes with
SHA-256, in order: the UTF-8 contents of
`agents/backroom-runtime/src/monid-http-adapter.ts`, with only the 64 hex
digits in the `MONID_ADAPTER_REVISION` literal replaced by 64 zeroes; one
NUL byte; the UTF-8 contents of
`agents/backroom-runtime/src/monid-contracts.ts`; one NUL byte; then the
unchanged bytes of `agents/backroom-runtime/tests/fixtures/monid-http-fixtures.json`.
Prefix the resulting hex digest with `sha256:`. This normalization avoids
hashing the revision into itself.

The run-response classifier and opaque path-parameter validation both affect the local revision. The observed API
date and OpenAPI version remain the same. Existing records qualified under
the previous adapter revision require reassessment and re-qualification
before new proposals can be admitted; updating the constant does not
rewrite those records or their review receipts.

## Registry (`agents/backroom-runtime/src/monid-endpoint-registry.ts`)

A record pins what SPAWN can actually know about a hosted endpoint at
qualification time: the local adapter revision, the inspected time, the
inspected metadata digest and the input-schema digest, the method, the
effect class, the price interpretation, the billing bound, the retry and
cancel behaviour, and an independent reviewer's receipt.

### Qualification rules (fail closed)

- The route must be `qualified`/`enabled`, not revoked, name the same
  provider and endpoint, allow the record's effect class, and carry the same
  billing bound as the record.
- A fixed price above the bound is refused. A metered price is a rate; the
  bound applies per run through `maxCost`.
- Qualification requires a verified review receipt (`MonidReviewReceipt`,
  version `spawn.monid-qualification.v1`): the receipt names the reviewer,
  the adapter revision, the provider/endpoint, the inspected schema and
  metadata digests, and the billing bound — and `qualify` verifies every
  binding against the inspected endpoint before pinning it. A receipt for
  a different revision, endpoint, digests or bound is refused
  (`MONID_REGISTRY_RECEIPT_MISMATCH`); a self-review (`adapter`/`system`)
  or a missing receipt is refused (`MONID_REGISTRY_REVIEW_INVALID`). A
  caller-supplied reviewer label is not evidence: the label's shape alone
  proves nothing about independence or authorization.
- An `independent` receipt is a claim, not verification: the registry
  only accepts one a trusted review verifier (`MonidReviewVerifier`,
  wired by the host when the registry is constructed) has confirmed —
  receipt id, reviewer, adapter revision, endpoint, inspected digests
  and billing bound, all matched exactly. Without a verifier, or when
  the verifier does not recognize this exact receipt, `qualify` refuses
  it outright (`MONID_REGISTRY_REVIEW_UNVERIFIED`): real admission is
  held until a trusted verifier is wired. The same check runs when
  records are restored (`MonidEndpointRegistry.parse` / constructor
  records), so a serialized record cannot smuggle an unverified review
  back in. The shipped verifier is an explicit allowlist
  (`createAllowlistReviewVerifier`): the host records the reviews the
  maintainer actually issued, and only those receipts verify. A stored
  `independent` record has therefore passed the verifier at `qualify`
  or restore time — the stored `kind` alone is never the verification;
  `admitProposal` still refuses fixture records as defense in depth.
- Qualification and restore share one invariant check
  (`assertReceiptBindsReviewedFields`): the receipt must bind the
  enclosing record's provider, endpoint, adapter revision, schema digest,
  reviewed metadata digest and billing ceiling. `qualify` checks it
  against the inspected endpoint; `addValidated` (restore) checks it
  against the restored record — a valid trusted receipt transplanted
  into a record with different reviewed values fails closed
  (`MONID_REGISTRY_RECEIPT_MISMATCH`), so a restored record can never
  borrow authority for evidence that reviewed something else.
- The record keeps the reviewed metadata digest
  (`reviewedMetadataDigest`, the evidence) separate from the latest
  observation (`inspectedMetadataDigest`): a metadata-only refresh moves
  the observation but never rewrites the evidence, so a refreshed record
  still restores against the original receipt without a new review.
- A fixture receipt (`kind: 'fixture'`) qualifies a record for drift
  coverage, but that record can never admit a real call
  (`MONID_PROPOSAL_FIXTURE_ONLY`). Only an independent receipt
  (`kind: 'independent'`) can admit.
- Record ids are digest-derived: a readable slug prefix plus the first 16
  hex characters of `sha256(providerId + '\0' + endpointId)`. Distinct
  endpoints can never collide — `/a-b` and `/a/b`, or long pairs differing
  only past a truncation point, get different ids — and qualifying a
  second endpoint under an id already held by a different endpoint is
  refused.
- Re-qualification supersedes the previous record (`supersedes` holds the
  digest of the replaced record).

### Drift assessment (priority order)

`assess(record, fresh)` compares a record against a fresh inspection.
Priority: **adapter** → **retired** → **schema** → **effect** → **price** →
**metadata** → none. Adapter, retired, schema, effect and price drift
invalidate fresh admission; a metadata-only change keeps the record
qualified and refreshes the observed digest (`inspectedMetadataDigest`)
while the reviewed digest (`reviewedMetadataDigest`) stays as evidence.
`assess` is pure — it never mutates
the registry; `applyAssessment` applies the outcome.

- **adapter** — the record was qualified under a different adapter
  revision; re-qualification is required.
- **retired** — the fresh inspection carries a deprecation whose `sunsetAt`
  has passed. A deprecated endpoint still works until its sunset; a retired
  one must not be admitted.
- **schema** — the input-schema digest changed.
- **effect** — the endpoint method changed (for example `POST` → `PUT`).
- **price** — the price interpretation changed.
- **metadata** — tags, categories, metrics or other metadata changed with
  no schema/effect/price drift.

### Admission and in-flight retention

`admitProposal` admits a fresh proposal only against a `qualified` record
for the same route; anything else is rejected with the reason, so stale
proposals never reach a drifted endpoint. Admission resolves against the
registry's **stored** record, never the caller-supplied copy: a record object
returned before an invalidation cannot admit afterwards, because the
registry — not the caller's copy — is the source of truth. A record the
registry never stored cannot admit at all. Admission also binds to the
stored **reviewed identity** (schema digest, reviewed metadata digest,
receipt, billing bound, adapter revision): the record id is reused when a
replacement qualification overwrites an invalidated one, so presenting a
superseded record object is refused (`MONID_PROPOSAL_SUPERSEDED`). A record
qualified under an older local adapter revision — for example restored
after an adapter upgrade — cannot admit until reassessed and re-qualified.
Retirement is enforced at qualification and at admission (injectable
clock), not only after an assess/apply cycle: an endpoint past its declared
sunset is stored `retired` and fresh proposals are refused. A record that
`requiresRemoteImmutability` is never admitted — routes needing stronger
remote immutability stay unavailable until that guarantee is qualified,
recorded explicitly, never assumed. A fixture-only record is never admitted
either — it exists for drift coverage, not for real calls.

`qualify`, `get`, `list` and `applyAssessment` return detached deep copies:
editing a returned record can never change the stored qualification or
billing state.

`retainInFlight` keeps an in-flight original on the metadata snapshot it
was admitted with and exposes `unpinnedUpstreamChangeRisk` when drift
appeared afterwards. The snapshot is kept; the risk is explicit. The risk
resolves against the **stored** record: a stale pre-invalidation copy
reports the risk once the stored record is invalidated, and a record the
registry never stored reports the risk (fail closed). A metadata-only
refresh keeps the stored record `qualified` while moving its latest
observation, so the original qualification identity is retained through
the refresh and compared: an in-flight original admitted under the
pre-refresh identity still reports the drift, while a check against the
refreshed identity itself does not.

### What can and cannot be pinned

- **Pinned locally:** adapter revision, inspected time, inspected metadata
  digest, input-schema digest.
- **NOT pinned:** the remote hosted revision. Monid has no revision
  pinning; a re-inspection is the only way to learn that a provider changed
  an endpoint. A retained snapshot never claims otherwise.

## Reviewed qualification record — initial endpoint

One endpoint was qualified from the recorded fixtures as the initial
record, with a **fixture** receipt (reviewer `reviewer-01`, reviewed
2026-12-11). It is fixture-only: it exists for drift coverage in the
tests and is **ineligible for real admission** — no independent review of
this endpoint has happened yet.

| Field | Value |
| --- | --- |
| Record | `rec-exa-search-74306353edd3025e` |
| Endpoint | `exa` `/search` (`POST`) |
| Route | `route-exa-search-01` |
| Effect class | `read` |
| Output contract | `spawn.findings.v1` |
| Price | fixed, `10000` micro-USD ($0.01) per call, `PER_CALL` |
| Billing bound | `10000` micro-USD, USD |
| Retry | 2 attempts, 500 ms base backoff |
| Cancel | `supported` |
| Review receipt | `q-rec-exa-search-01`, reviewer `reviewer-01`, kind `fixture` |
| Adapter revision | `sha256:08b57b8834e882f1d836c20bb27cf50d1e464ec1301d82d6cafbc4c1d2c8a477` |
| Schema digest | `sha256:183bba801ceda943cf2ffaf60aec74f1f17601c74ef99d13684d23624507542d` |
| Metadata digest | `sha256:115189695634ded0a39feef3fde0aa83208ec7f1e168fd04e9a2a3ee76e8285a` |
| Required body field | `query` |
| Doc | https://docs.exa.ai/reference/search |

The record is produced by `MonidEndpointRegistry.qualify` in
`tests/monid-endpoint-registry.test.ts` ("qualify pins the inspected
endpoint, price and reviewer") and the drift cases are covered by the same
file. A metered endpoint (`firecrawl` `/scrape`, $0.002/page) is qualified
in the same file to pin the metered-bound rule.

## Tests

- `tests/monid-http-adapter.test.ts` — 22 tests: discovery normalization,
  malformed and injected inputs, inspect (incl. non-USD price, non-https
  docUrl, 404/410, response-identity rejection), run outcomes (completed,
  provider error, blocked, accepted, timed-out, rate-limited, max-cost,
  wallet, malformed status), route precheck (incl. route-identity
  mismatch and maxCost defaulting from the route bound), run-input
  plain-object checks, get/stop lifecycle (incl. getRun response-identity
  rejection), transport failures and
  timeouts, price/money conversion, path and digest helpers.
- `tests/monid-endpoint-registry.test.ts` — 21 tests: qualification and its
  refusals, verified review receipts (incl. mismatch and self-review
  cases), unverified independent receipts refused at `qualify` and at
  restore (incl. allowlist-verifier acceptance of the exact receipt),
  restore binding the receipt to the enclosing record (incl. a valid
  trusted receipt with a mismatched record failing closed, and a
  metadata-refreshed record still restoring),
  fixture-only admission refusal, detached copies, record-id
  collision cases, duplicate-id rejection, metered qualification, drift
  detection in priority order, retirement, `applyAssessment`, fail-closed
  admission, in-flight retention (incl. stale-copy, unstored-record, and
  metadata-refresh original-identity risk), serialize/parse round-trip with tamper rejection,
  re-qualification supersedes, drift report.
- Fixtures: `tests/fixtures/monid-http-fixtures.json` (21 recorded cases,
  pinned to the 2026-12-11 observation; one fixture note carries an
  instruction-like string on purpose — the adapter must return it verbatim
  and never act on it).

Run: `npm run check:types` and `npm test` in `agents/backroom-runtime`.
