# XWIB guest protocol v1

This version transfers control of a temporary guest between one registered project and SPAWN’s isolated room 002. The project keeps the guest's actual data. The browser follows top-level HTTPS redirects. Each server manages its own first-party session. No wallet, inventory, camera, arbitrary target URL or shared account is part of the protocol.

## Establish trust

Agree on a unique world slug, display label, exact HTTPS origin on each side and a per-world 32-byte random server secret. Use the same canonical origins throughout, including any non-default port. Omit trailing slashes. Use one world per origin. Check the pinned SPAWN host's `GET /.well-known/xwib-world.json` for protocol `xwib-guest/1`, the pinned origin and room `002`. Stop on an unexpected origin, version, document type, redirect or error. Discovery cannot establish trust by itself.

All opaque fields below are independent cryptographically random 32-byte values or SHA-256 digests, encoded as unpadded URL-safe base64 (43 ASCII characters). To hash an opaque string, hash its UTF-8 representation exactly as transmitted, then encode the resulting digest. Use a standard library. Never decode the input before hashing. Treat SPAWN’s challenge as opaque.

## Browser sequence

1. A deliberate click opens SPAWN `GET /xwib/start?world=SLUG`. SPAWN stores a five-minute initiation cookie keyed by a unique launch state and redirects to the registered project’s `GET /xwib/authorize?state=STATE&challenge=CHALLENGE`. A ninth pending launch returns 429 until an earlier proof is consumed or expires. No caller chooses a callback.
2. Set a first-party session and bind state, challenge and a fresh consent nonce to it. Require the visitor’s explicit confirmation by same-origin POST within two minutes. Reject duplicate fields, a reused form, or a second unresolved visit. Declining at this point is local.
3. On approval, atomically freeze guest writes and store the visit ID, code, returnVerifier, state and challenge. Persist before contacting SPAWN. Send `prepare` over the back channel. On a verified prepared reply, redirect with HTTP 303 to SPAWN `/xwib/arrive?world=SLUG&visit=VISIT&state=STATE&code=CODE`.
4. SPAWN matches the original browser proof, route, state and code. A retry before activation can redeliver the same grant to the same browser. It cannot renew the deadline or activate a second guest. The browser receives a fresh visit cookie and a 303 to `/world/portal?visit=VISIT`. Room readiness and a second explicit approval precede activation. A cancellation at this point aborts and returns to the project’s `/xwib/resume`.
5. On a confirmed exit SPAWN freezes guest control. The browser navigates to the exact project origin at `/xwib/return?visit=VISIT&code=RETURN_CODE`. Match the original session and visit, then send `redeem` with the new code and the saved verifier. Never take a verifier from a URL. Clean the callback URL immediately with a 303, including failures. A locally persisted terminal decision allows resume.
6. Provide a visible `/xwib/resume` page that uses authenticated status for interrupted visits. For a prepared visit, offer cancellation or an explicit retry of the original arrival, even when the broker saw the request and the browser lost its response. For an active visit, reopen the same SPAWN visit in the original browser. A returning session can retry the same return through that SPAWN page.

Keep all callbacks free of third-party resources. Use no-store and no-referrer on redirects and callbacks, and Secure, HttpOnly, SameSite=Lax first-party cookies. Use exact Origin checks and single-use anti-forgery nonces for consent forms. A strict-origin policy on form pages preserves the Origin header. Do not log URLs, query values, request bodies, guest data, auth headers or cookies.

## Server API

Send POST to the approved SPAWN origin at `/xwib/v1/{operation}` with `Authorization: Bearer SECRET` and `Content-Type: application/json`. Send a `User-Agent` that names your software, because a firewall may drop a request without one. Use no cookies, browser Origin header, query string or redirects. The body must be one flat UTF-8 JSON object, at most 2,048 bytes, with unique names and exactly the specified fields. Every operation takes `world` and `visit`.

| Operation | Additional required fields | Effect |
| --- | --- | --- |
| prepare | state, challenge, codeHash, returnChallenge | Reserve for 120 s. Use hash(code) and hash(returnVerifier). An identical retry returns the existing decision without extending it. |
| status | none | Recover the current durable decision, including expiry. No return code is disclosed. |
| abort | none | Cancel an uncommitted request. A never-seen visit is fenced against a delayed prepare. Cannot cancel an active guest. |
| redeem | code, returnVerifier | Complete the pending return. An identical receipt retry is safe. A stale return cannot affect a newer generation. |

A successful reply is JSON with status 200. The keys are world, label, origin (the registered project's origin), phase, generation and expiresAt (Unix milliseconds). A prepared response also has boolean arrived. Require all identifiers to match your stored request and reject decreasing generations. Keep a compare-and-set version on the partner record so delayed responses cannot override a newer record.

| Phase | Authority and recovery |
| --- | --- |
| prepared | Generation 0. Partner is frozen, SPAWN cannot move. At expiry the broker records aborted. |
| active | Generation 1 or later. Only SPAWN has guest control, for a maximum of 30 minutes from activation. |
| returning | Both sides frozen. The code lasts up to 90 s within the active lease. An unredeemed code can expire back to active at a new generation. |
| returned | Terminal, generation 2 or later. A redemption or broker-confirmed lease end released the guest. |
| aborted | Terminal, generation 1. No activation occurred. |

Only a verified terminal decision authorizes local recovery. No inference from a client clock, missing receipt or HTTP error is safe. Invalid requests return 400, unauthorized back channels 401, closed admission or wrong proof 403, unavailable visits 404, stale decisions 409, rate limits 429 and outages 5xx. An error body may contain an error string. Recover through status with bounded retries. An authenticated 404 with error `unknown_visit` for an unresolved prepare can be followed by abort to establish a durable cancellation. While your record has never left `preparing`, its code has not reached a browser. In that state alone, a 401 with error `unauthorized`, a 403 with error `admission_closed` or a 429 with error `slow_down` is final: discard the code and release the guest. Never reuse visit IDs. Reconcile before the 24-hour terminal retention window expires. Escalate unresolved records to the operator.

## Browser and host writes

The browser posts to the same-origin `/xwib/v1/session` endpoint using its visit cookie. Send `action` and `visit` for status. For activate, cancel and leave, also send the current integer `generation`. Browser replies include the broker’s `remainingMs`, zero for terminal decisions. Subtract the entire request duration measured on a monotonic clock. Freeze controls on timeout, expiry or loss of visibility. A tab without a Web Lock may check status, cancel or return but must never drive a guest. A local timer cannot authorize resumption in the host world.

Fence host input using a write epoch captured when each input is accepted. Clear it in the transaction that freezes the guest. Issue a fresh epoch only after a verified return or abort. Compare the captured epoch in every mutation, including delayed jobs and retries. A guest that has returned must reject work queued before departure.

## Conformance checks

Use a disposable staging deployment. Exercise duplicate submission, late delivery after cancellation, two simultaneous arrivals, reload after activation, mismatched session, interrupted return, repeated redemption, a disabled route and a second project. Check the real game write path while frozen. Preserve the previous local position only in the host’s own storage and resume on a clear pad after verified completion. The guest bridge never promises continuous physics between engines.
