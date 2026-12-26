# From a finished run to reviewed work (M08)

Spawn issue: [#1129](https://github.com/Spawn-Backrooms/spawn/issues/1129). Builds on [run lifecycle](monid-run-lifecycle.md) (M07).
Implementation: `agents/backroom-runtime/src/monid-evidence.ts`. Tests: `agents/backroom-runtime/tests/monid-evidence.test.ts`.

A finished run is only something to look at. `MonidEvidenceDesk` keeps four records apart:

1. **Original**: exactly what Monid returned, with its digest.
2. **Files** the output names, copied before their links expire.
3. **Review**: a named person's or agent's decision about those exact bytes.
4. **Knowledge**: a statement someone wrote and accepted, with how far it may be reused.

None follows from the one before. Nothing is mounted or enabled.

## Opening

`open(originalId)` takes the run from M07 and writes the evidence in one transaction. Doing it twice returns the same record. Failed, stopped and superseded runs do not open.

The host's `contractFor(scope)` supplies the reader for that route's output and the stage's own acceptance text, so a caller cannot choose a softer contract. Output that breaks the contract is kept and marked invalid. Empty results and stated limitations are recorded.

After the handover M07 keeps no copy of the output, so erasing it here leaves none there.

## Files

Each file needs an allowed address (checked by M03), an allowed type, matching first bytes for common formats, and a size counted while it is read. The record keeps its digest, size, type, licence text, host and time, not the signed link.

If a link has expired, the same run is read once more for a fresh one. That read is a GET and buys nothing. A file that still cannot be had is `missing` with a reason, and a missing required file blocks acceptance. Files whose terms forbid a copy are `NOT_RETAINABLE` and are never fetched.

The host's `fetchFile` must refuse redirects and private addresses. One file has 60 seconds from the request to its last byte (`fileTimeoutMs`), then counts as `FETCH_FAILED`.

An SVG can hold a program, so it is kept only as a still picture. One with a script, an event handler, an embedded page or an outside address is refused as `ACTIVE_CONTENT`. Character references such as `&#114;` are read first, so they hide nothing. Show it only in an `<img>`, never inline in a page, and serve every stored file with `monidFileHeaders(contentType)`.

## Review

The reviewer names the `subjectDigest`, which covers the original, the contract, the acceptance text, the stage and workflow revisions and every file. If any of them changed, the review is refused. After a review no file can be added or replaced, and each read of a file checks its digest.

`accepted` needs valid output, the reviewer's statement that it meets the stage's standard, all required files, and a stage that is still current. It moves that stage once, in the same transaction. A second good result for the same stage revision cannot move it again.

`revision-needed` and `rejected` are history. They start nothing: another try needs its own admission and budget. Provider billing does not depend on the review.

The actor that ran the tool cannot review the result or turn it into room knowledge (`MONID_REVIEW_OWN_WORK`). A host may allow it with `mayReviewOwn`, for a person working alone.

## Reuse and deletion

- `acceptKnowledge` limits a statement to `this-stage` or `this-room`. It never reaches another room or a model's training.
- `share` gives another room only the chosen files of accepted work, with the room, contributor and reviewer named. No account, tenant, credential, request or raw output.
- `withdrawKnowledge` stops use and keeps the reason.
- `erase` removes the output, its stated limitations, statements and files. Digests, hosts, the review and the fact of removal stay.
- `outcomes` counts reviewed and accepted uses of a route in one room, for the choice in [M04](monid-tool-selection.md).

Provider text is data at every step. Nothing here reads it for instructions, permissions or identities.

## Not proven or not done

- No live run and no real expiring link. Monid's API reference says that reading a run again returns a new link (checked on 2026-12-22). It also says that a file can expire for good, and then the link is replaced by `expired: true`.
- The first-bytes check is not a virus scan or a full file parse.
- `erase` does not touch the request kept by M06, which is needed to recover the run, or what the agent already saw when a quick run returned directly.
- The adapters for the host's stage store, reviewers and file storage belong in the private repository.
