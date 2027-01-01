# Versioned management API

**Status: proposed Menagerie 4 contract, version 1.0.0. Not shipped behavior.**

This reference is for daemon, CLI, dashboard and integration developers.
The [OpenAPI document](openapi.yaml) defines management payloads.
This page defines rules that OpenAPI cannot express. Both are normative.
The [node ownership decision](../node-ownership.md) defines the authority boundary.
The private node protocol, production handlers and UI are outside this contract.
Implementation must supply separate conformance evidence before advertising a feature.

## Surfaces and versions

| Surface | Version and authority | Authentication and authorization |
| --- | --- | --- |
| `/api/v1/*` | This management contract | Local process credential or remote management identity; target-scoped permissions |
| Legacy `/api/*` | Frozen [3.x reference](../../maintainers/compatibility-baseline.md) | Preserve its process-token, Origin, Host and body checks and exact error envelopes |
| `/v1/models`, `/models`, `/v1/chat/completions`, `/v1/systemone`, `/v1/realtime` | Stable consumer protocol; not management v1 | Consumer listener and inference permission, independent of management permission |
| Private node transport | Independently negotiated node contract | Peer identity, target-owned grant and enrollment generation |
| Local files, service control and desktop bridge | Local owner and platform contract | OS identity and explicit local consent; not a remote filesystem or shell API |

The two uses of `v1` do not share a release cycle.
Management changes must not rename model IDs, change consumer error shapes,
alter stream frames or modify realtime negotiation.
Typed SystemOne decisions retain their declared typed response, validation and
error behavior. A management error envelope must never replace one of these
consumer responses. The gateway retains the 3.x loopback restrictions until
the separately tested authenticated remote inference path is available.
The legacy optional LAN dashboard must not expose inference or v1 token bootstrap.

Clients first read `/api/v1/capabilities` on the selected server.
It returns implemented semantic versions, explicit features and server time.
An OpenAPI path is not a feature advertisement.
Use only an advertised version and feature. An unavailable feature returns 501
`unsupported_operation`; an unsupported version returns 406 `version_unsupported`.
An old server can return its existing 404 for the capabilities path.
The client can then enter explicit legacy mode. It must not probe by making writes.

Additive response fields and new optional request fields can use a minor version.
Clients ignore unknown response properties and unknown feature names.
The response schemas here describe the exact 1.0.0 producer shape; later minor
versions can add fields. Servers reject unknown request properties except typed
engine option keys, which they validate against the selected engine's schema.
Do not add required fields, change null semantics, change existing enum meanings
or silently extend a closed state enum within v1. Use a new major for those changes.
Unknown stream event types can be ignored; known types must retain their schema.
Feature negotiation precedes use of an additive operation.

Keep legacy spellings, data projections, errors and CLI grammar as adapters to
shared application services, not a second lifecycle owner or an HTTP redirect.
An adapter translates `expected=REV` into the same revision guard and maps the
result back to the legacy 409/`error` or 422/`detail` contract as appropriate.
It must not wrap a failed consumer stream in a management error.
There is no route retirement in this decision.
Deprecation requires a published replacement, parity evidence, a migration guide,
and at least one stable major-release overlap before a separately approved removal.
Send standard `Deprecation`, `Sunset` and `Link: rel="deprecation"` headers only
after that decision sets dates; do not invent a sunset now.

Mixed management versions do not authorize a node protocol downgrade.
An incompatible peer stays visible as incompatible, accepts no mutations and
retains local service and queued requests. Do not convert state, retarget a client
or replay an inference request to hide incompatibility.

## Identity, scope and representation

IDs are opaque, immutable and never reused. Names, aliases and paths are not IDs.
The identity of a node-owned object is `(node_id, id)`.
Top-level object endpoints require `node_id`, even on a standalone installation.
`/node` is the sole local identity shorthand. It never means the entire fleet.
Node paths contain their target in the path and must not also accept a target query.
Reject unknown, repeated or contradictory query parameters with 400.

Links and `Location` are relative, same-origin `/api/v1/` references.
They include the node scope in the path or query. Never return a worker's private
address, private engine port, credential, or redirect to another authority.
Clients must validate scope before following a link. A coordinator uses its
authenticated node adapter; clients do not follow an untrusted discovery address.
Discovered candidates are untrusted labels, not paired or eligible execution targets.
Pairing, certificate enrollment and identity proof are owned by the trust contract.
`createGrant` only commits an already locally approved principal.
It is not a remote self-enrollment escape hatch.

Represent revisions as unsigned decimal strings. They increase on the owner,
including restore and tombstone creation. Do not roll a revision backward.
Observations do not change configuration revisions.
Use UTC RFC 3339 timestamps, integer byte counts and durations with `_ms` units.
`Retry-After` is whole seconds. Numbers cannot exceed JavaScript's safe integer
range; larger future quantities need a string encoding in a new field.
Unknown values are explicit `null`, never fabricated zeroes.
Absent engine options mean inheritance. Explicit zero, false and automatic engine
sentinels remain explicit values. Null is not an engine-option reset operation.
Replace the complete options map to remove an override.

### Collections and cursor expiry

Filters in OpenAPI combine with AND. There are no hidden cross-node searches.
Default limit is 30; accepted range is 1–100. Lists sort by stable object ID;
activity sorts by `(at, activity_id)`. The first page pins a consistent snapshot.
The cursor binds snapshot, sort position, all filters, node, principal and
authorization generation. Subsequent requests repeat the same filters and limit.
Changing these inputs or supplying a malformed cursor returns 400 `invalid_request`.
A cursor from another identity or scope returns 403 without revealing its contents.

List snapshots live for 300 seconds from the first page, without renewal.
`next_cursor: null` ends the snapshot. An expired or evicted snapshot returns 410
`cursor_expired`, with a scoped collection `resync` link.
Discard accumulated pages and list again. Do not merge pages from different snapshots.
Recheck current authority on each page; revocation invalidates the cursor immediately.

## Authentication and request boundary

V1 requires authentication on reads, streams and writes.
This is stricter than some legacy reads; the legacy adapters retain their behavior.
On loopback, the CLI obtains the current process credential through the existing
owner-only local bootstrap. A same-origin dashboard obtains it through its trusted
bootstrap, holds it in memory and sends `X-Menagerie-Token`.
Do not put credentials in URLs, persistent browser storage, event IDs or logs.
Process restart invalidates this credential. It grants local owner permissions
only on the loopback listener; a remote listener must reject it.
No account or coordinator is required for standalone local use.

Remote management requires explicit listener opt-in, TLS and an expiring bearer
identity issued by the trust service. Reject ambiguous requests with both credential
types. Management and inference permissions are independent. Neither implies the other.
Authenticate before target lookup; check the caller's scope before contacting a peer.
The worker independently checks its local grant, generation and current policy.
Never turn a peer's transport failure into an authentication denial.
Return 401 for missing, invalid or expired credentials; return 403 for an authenticated
identity denied by policy, a foreign Origin, or an invalid Host.
An authorized caller gets 503 for an unreachable node. Unknown visible objects get 404.
Do not expose whether a denied object exists.

Each operation declares `x-required-permissions` in OpenAPI; multiple entries
mean all are required. `x-local-owner-only: true` requires current local owner
authority; a delegated grant cannot invoke or replay these commands.
`x-owner-access: true` additionally permits access to the
caller's own receipts and jobs while that caller retains the original mutation's
permissions and scope. On listOperations this exception requires an exact
`idempotency_key` filter and cannot list other commands.
This lets a mutator resolve an ambiguous acknowledgement without granting general
activity visibility. It does not survive a revoked grant or generation change.
A grant also limits deployment IDs. An empty deployment list
means none, not all. A local owner can authorize new deployments; delegated creation
needs an explicit provisioning grant issued under the trust policy. A deployment
grant alone cannot authorize arbitrary creation, engine acquisition or global settings.
Remote grant changes cannot expand the caller's authority or approve its own pairing.
`cancelOperation` additionally requires the original operation's permissions and
ownership, or explicit local administrative authority. A job read grants no cancel right.
Revocation closes delegated sessions and cancels active delegated requests.
Committed deployments remain locally owned; revocation is not an implicit pool stop.

Check Origin against the selected management authority whenever present, including GET
and stream handshakes. Validate Host against the configured listener, not forwarded
headers supplied by an arbitrary client. Non-browser CLI requests may omit Origin.
Do not enable wildcard credentialed CORS. A browser bearer credential does not bypass
Origin checks. Trust forwarding headers only from an explicitly configured proxy.
No token bootstrap or loopback shortcut is available through that proxy.

Every management write, including DELETE and bodyless cancel, requires a valid
`Content-Length` (zero when bodyless) and `Idempotency-Key`.
Reject transfer encoding, compressed bodies and conflicting framing.
Require `application/json` for nonempty bodies; reject duplicate JSON keys,
nonfinite numbers, depth above 32 and bodies above 1,048,576 bytes before dispatch.
Bound decoded bodies as well as declared lengths. A smaller endpoint-specific
schema limit still applies. Bodyless writes reject a nonempty body.
Limit request headers to 16 KiB, URI to 8 KiB and an event frame to 64 KiB.
Oversized headers return 431 `invalid_request`; an oversized URI returns 414
`invalid_request`, before any operation is admitted.
Return 413 for a body bound; invalid framing is 400; missing length is 411.
No management operation accepts caller shell, arbitrary download URLs or target paths.
Provisioning resolves an approved `source_id`, immutable revision and digest through
target-owned policy. Recheck policy and integrity before each mutating step.

## Writes, revisions and reviewed effects

Create returns 201, a scoped `Location` and strong ETag when it commits immediately.
Long-running work returns 202 with a durable operation resource, never just a transient
task ID. GET does not start work. Inventory creation uses reviewed provisioning.
Engine and artifact content identities are immutable, so they have no edit operation.
Deletion removes an unreferenced node-owned artifact copy, not an upstream manifest.
In-use removal returns 409. The local owner can also remove an installed engine
copy with `POST /api/v1/engines/{engine_build_id}/remove`. This does not retire a
legacy route or remove an upstream recipe. Use the installed copy's `ETag` from
`GET /api/v1/engines/{engine_build_id}` as `If-Match`, even though the method is
POST. The tag identifies the installation, not its changing probe observations.
A repair or reinstall changes the tag. Active, rollback and referenced copies
return 409; stale and missing preconditions cannot remove any copy. An identical
authorized retry returns the saved result, even after the copy has disappeared.

Editable reads return `ETag: "node-id/resource-id/REV"`.
Updates, proposal discard, lifecycle review, approved lifecycle action and resource
deletion require that exact strong `If-Match`. Reject weak tags, wildcards, lists and
tags from a different resource. Missing precondition is 428; stale revision is 412
`revision_conflict`. The response can include the current revision only if authorized.
Refresh, reconcile the operator's intent and review again. Never retry by substituting
the new revision automatically. Deletion leaves a tombstone; IDs cannot be recreated.

PATCH on a deployment replaces its complete `desired` configuration.
It increments the revision but does not mutate committed configuration or live routing.
GET returns both. Creation starts unloaded. Apply commits the proposal as a new
revision and clears `desired`. Membership and shared-policy edits require an unloaded
unit or an explicitly reviewed reload. Aliases remain instance-specific; a native pool
has one lifecycle owner. Model-level legacy stop expands to the complete serving unit.
An instance can be disabled in a proposal without removing its membership or installed
artifacts. A proposal restore selects an earlier applied revision and stages its
configuration for a separate review and apply. It does not restore a running process.
Settings PATCH replaces only the documented safe settings values, not hidden legacy
settings. Unmodeled settings retain their legacy adapter; no values are dropped.

`validate` returns a plan with exact affected units, unload scope, required permissions,
disk/download effects, interruption intent, payload digest and scope fingerprint.
It does not admit work, reserve memory or certify model quality.
Estimates are advisory; unknown estimates do not block launch. Measured temperature
and headroom safeguards still run at admission. Validation failure returns 422 and
no token. A start reviews `action=start`; stop reviews `action=stop`.
An apply reviews the saved proposal with `action=apply`.
`mode=now` requires `confirm_interrupt=true`; other modes cannot imply interruption.
`mode=idle` queues application, then rechecks all preconditions before applying.

The target issues an opaque plan token with at most 120,000 ms lifetime.
Authoritative expiry uses the issuer's monotonic clock; wall-clock `expires_at` is
display information. Bind the token to principal, grant generation, node, action,
resource revisions, membership, captured engine/artifact identities, proposed
configuration, payload digest, mode, deadline and exact unload/interruption consent.
Provision approval uses the stored immutable manifest; it cannot replace its content.
An approval echoes only token, digest and fingerprint. It cannot expand effects.
Recheck all bindings under the node lifecycle lock immediately before admission.
Changed facts or consent return 409 `plan_invalid`; expiry returns 409 `plan_expired`.
Do not silently recalculate the plan. A fresh operator review is required.
Consume a plan once on acceptance. Only a replay of the same accepted management key
can retrieve its receipt without another admission. A different key cannot reuse it.

Plan digests use RFC 8785 JSON Canonicalization Scheme (JCS), UTF-8 and SHA-256.
Reject inputs that JCS cannot represent. The provisioning payload is
`{node_id, action: "provision", manifest}`. A deployment payload is
`{node_id, deployment_id, revision, review, configuration}`.
`review` is the exact ReviewRequest. `configuration` is the saved desired
configuration for apply and the committed configuration for start or stop.
The scope fingerprint hashes `{node_id, revisions, effects}` from the plan.
`revisions` lists every mutable dependency sorted by `(node_id, id)`.
These digests do not substitute for the issuer's authenticated token or live checks.

### Management keys and ambiguous results

All writes use `Idempotency-Key: m1.<creation_unix_ms>.<random_UUIDv4>`.
Use the capabilities server time to account for clock offset.
A new key must be within five minutes of server time in either direction.
Older unknown keys return 409 `operation_key_expired`; future keys outside the window
return 400. Never execute a late unknown key as a new command.

The deduplication namespace is `(authenticated principal, grant generation, node_id, key)`.
Bind it to method, canonical route and query, strong precondition and canonical JSON
payload digest, including the review approval. Canonical JSON uses JCS;
array order remains significant and transport whitespace is not significant.
A duplicate with different bindings returns 409 `operation_key_conflict`, even at a
different route. No credential or correlation header is part of the payload digest.
Check current authorization before returning any cached response.

For asynchronous work, commit the receipt, key binding and durable job before
dispatching a side effect. Engine selection, removal and cancellation bind the
key before changing node-owned state. They commit a recovery marker with the
change until the full result is durable. Removal retry can recover the result
without removing a later installation of the same content.
Retain the full accepted response for at least 24 hours from acceptance, across restart.
An identical authorized retry in that window returns the same status, body and Location,
with `Idempotency-Replayed: true`. GET on Location returns current progress.
Past that window, reject an expired key even if a receipt has been compacted.
The timestamp and five-minute first-use window prevent an old key from becoming new.
Retain operation/job history under the history policy; its deletion does not reopen
expired key admission. Grant rotation creates a new namespace and invalidates old
authority; it does not authorize resubmission of an ambiguous operation.

Authentication and malformed-schema failures do not bind a key.
After authentication, authorization and structural validation, bind the key to the
returned result, including a precondition or plan failure. Corrected intent needs a new
key and, when applicable, a new review. Repeated cancellation uses its own key but
targets the original operation.
On connection loss, retry the identical key or look it up through `listOperations`;
never make a new launch key to resolve an ambiguous acknowledgement.
No part of this rule permits inference request replay.

## Operations, jobs and cancellation

An operation is a durable management command receipt. A job is the node-owned execution
of that command. Their IDs are distinct from allocation IDs and inference request IDs.
Operation and job states agree at an observed revision; remote caches may be stale.
Queued → running → succeeded/failed/rejected is the normal progression.
Queued or running → stopping → cancelled is cancellation, after cleanup is confirmed.
Completion may win at any point before cancellation becomes terminal.
Terminal states never transition to another terminal result.

Cancel returns 202 while cleanup is pending, or 200 with an unchanged terminal result.
Cancel of a queued apply leaves its saved proposal pending.
Cancel of an admitted launch stops only its allocation and becomes cancelled after
the owner confirms cleanup. Cancel of a completed launch does not undo it; use stop.
Transfer cancellation must stop the isolated transfer process, not just its coroutine.
Retain verified files and report them in `retained`; partial bytes may be reused only
after explicit retry and verification. Do not promise atomic rollback of downloads.
`stopping` is not `stopped`, and loss of contact is not evidence of cancellation.
Report unknown deployment observations and 503 status-read failure until reconciled.
After restart reconcile durable jobs and owned process identity before reporting a result.

The local owner submits an approved recipe ID to `POST /api/v1/engine-installs`.
The original `202` and its operation `Location` are replayable even after a
restart clears the discovery cache. The engine manager owns execution; the
management registry records admission and status, and never redispatches the
same receipt. A job interrupted before selection reports failure or confirmed
cancellation after restart; one that committed selection reports success.
`GET /api/v1/engine-installs/{job_id}` reports the detailed engine job and its
strong ETag. The install collection lists recent jobs only. A terminal job's
detail, selected build link and final ETag remain available through management
history after that job leaves the recent list. Engine cancellation requires
that tag, both for `DELETE` on the
engine job and for cancellation through its operation. The engine job reports
`cancelling` with 202 while cleanup runs; it reports `committing` with 200
when selection has already won and cannot be cancelled. A current
terminal result is returned unchanged. Engine activation and rollback are
local selection commands with their own management keys; they verify the
selected installed bytes and do not start inference.

Stop reviews the complete pool, including drain or interruption effects.
Report stop success only after the owner reaps its process tree.
Stopping never deletes configuration, artifact copies or history.
Detach reports `remote_revocation_confirmed=false` if offline cleanup is unconfirmed.
A coordinator tombstone alone does not prove the worker revoked access.

## Events and consumer streams

Management `/events` is SSE. Each frame has `event` equal to Event.type,
`id` equal to Event.cursor, and a JSON `data` value matching Event.
Start without a cursor to observe new events after the initial inventory reads.
Resume with either `cursor` or `Last-Event-ID`; if both are present they must match.
Event cursors bind node, filters and authority, like collection cursors.
Order is per node; no fleet-wide ordering or exactly-once delivery is promised.
Deduplicate by cursor. A reconnect can repeat the last frame.

Keep at most 10 minutes or 10,000 events per node, whichever limit is reached first.
Expired history returns 410 `cursor_expired` before streaming, with an inventory
resync link. The client must refresh inventory and jobs, then open a fresh stream.
Send a comment heartbeat at least every 15 seconds.
Bound each subscriber queue to 256 events and 1 MiB.
On overflow, send one `resync_required` frame if possible, then close; otherwise close
and make its old cursor expire. Never allow backpressure to block lifecycle work.
Recheck authorization on delivery and close immediately on revocation or expiry.
At most 16 streams per principal per node; further connections return 429.

Deployment `/live` is a different SSE stream. It starts with a LiveSnapshot,
coalesces at up to four snapshots per second and has no replay promise.
Send `event: snapshot`, no replay ID, and the same 15-second heartbeats.
Disconnect when a subscriber cannot consume the bounded queue.
GET deployment and activity polling remain recovery paths.
Neither management stream contains prompts, generated content or raw engine logs.

The consumer chat stream keeps its existing SSE chunks and `[DONE]` terminator.
Realtime keeps its existing WebSocket handshake, typed messages, cancellation and
close semantics. These frames are not Event or LiveSnapshot.
Do not use a management bearer as an inference grant or encode it in a WebSocket URL.
For a remote consumer path, use the separately negotiated inference credential and
listener; unsupported clients retain the existing local path, not weaker remote auth.
Client disconnect, request cancellation or deadline must propagate to the selected
node's request handle. Upstream failure closes the downstream stream without replay.
If cancellation cannot be proved, report uncertainty through request status/activity;
closing a socket alone is not proof that engine work stopped.
Durable pool ownership is not leased to the stream. Do not stop unrelated work.

## Errors and recovery

All v1 failures have `{error, correlation_id}`.
Messages are bounded human text; clients branch on `error.code`, not message wording.
Emit `X-Correlation-ID` on every response and match the body on errors.
It is a safe opaque value, not an echoed unvalidated header.
Never include tokens, source credentials, private addresses, paths, command lines,
prompts, response bodies, raw exceptions or raw logs in errors, activity or events.
Schema extra-field rejection is also a redaction boundary.
Allowlisted evidence reports status, source, timestamp and age, not raw diagnostics.

| Status | Stable codes | Recovery |
| --- | --- | --- |
| 400 | `invalid_request` | Correct syntax, framing, scope inputs or cursor filters |
| 401 | `unauthenticated` | Refresh identity; bearer responses include `WWW-Authenticate` |
| 403 | `scope_denied` | Obtain explicit authority; no automatic fallback to another node |
| 404 | `not_found` | Refresh visible inventory; deleted IDs cannot be reused |
| 405 | `method_not_allowed` | Use the documented method; include `Allow` |
| 406 | `version_unsupported` | Select an advertised management version |
| 409 | `lifecycle_conflict`, `resource_in_use` | Wait for observed lifecycle completion or choose safe explicit action |
| 409 | `plan_invalid`, `plan_expired` | Fetch current state and obtain new review |
| 409 | `operation_key_conflict`, `operation_key_expired` | Inspect the original operation; never create a replacement launch blindly |
| 410 | `cursor_expired` | Discard partial snapshot, follow scoped `resync`, reconnect |
| 411 | `length_required` | Set Content-Length, including zero for bodyless writes |
| 412 | `revision_conflict` | Refresh and reconcile; do not overwrite |
| 413 | `body_too_large` | Reduce payload; no implicit unbounded upload route |
| 414 | `invalid_request` | Shorten the URI; do not move credentials into it |
| 415 | `unsupported_media_type` | Send uncompressed JSON |
| 422 | `validation_failed` | Correct typed input or compatibility failure; no side effect |
| 428 | `precondition_required` | Read the resource and send its strong ETag |
| 429 | `rate_limited` | Honor Retry-After; exponential backoff with jitter on safe retries |
| 431 | `invalid_request` | Reduce header size |
| 500 | `internal_error` | Use correlation ID; resolve ambiguous writes by their original key |
| 501 | `unsupported_operation` | Do not call an unadvertised feature |
| 503 | `unavailable` | Keep local state; honor Retry-After; do not claim rejection or cancellation |
| 504 | `deadline_exceeded` | Inspect original operation; timeout is not proof of no side effect |

`retryable` permits transport retry only under the key and no-replay rules above.
429 and retryable 503 responses include Retry-After of 1–3600 seconds.
Do not automatically replay a review after token expiry or replay inference after 429.
Cancellation and terminal failure are observable results, not localized exceptions.

## Compatibility coverage and verification

[destinations.json](destinations.json) joins **every** row of both #188 inventories
and both delta sets to one explicit family decision. Each row retains its exact
surface key, declaration, consumer and source authority in the frozen inventory.
The test rejects an unmapped family and verifies every mapped operation has a
destination entry. Operations without a destination in `destinations.json` are
retained as legacy handler adapters until their delivery owners supply schemas
and parity evidence; the test does not assert full OpenAPI coverage.
This is a total decision mapping for the inventoried families, not a claim that
every OpenAPI operation has a destination. No legacy route is retired.
For unmodeled workflows the decision is to retain the exact legacy handler adapter
until its delivery owner supplies schemas and parity evidence.

The executable [exchange fixture](../../../tests/fixtures/management_api/exchanges.json)
walks capabilities → empty local node → discovery → provision review/approval →
installed inventory → proposal → apply → launch review/approval → ready →
consumer stream → stop review/approval → unloaded.
It includes stale revision, invalid token, scope denial, expired cursor,
management-key replay/conflict/expiry, cancelled transfer and completion-wins cases.
The checker validates schema, scoped links, ETags, state transitions and cross-step
bindings. It does not start a daemon or prove production lifecycle behavior.

Run the existing locked backend checks on the dedicated files:

```sh
uv run --no-sync ruff check tests/management_api_contract.py tests/test_management_api_contract.py
uv run --no-sync ruff format --check tests/management_api_contract.py tests/test_management_api_contract.py
uv run --no-sync python -m pytest -q tests/test_management_api_contract.py tests/test_compatibility_baseline.py
```

Full OpenAPI lint and JSON Schema example validation use isolated project-scoped tools.
They do not change the shared dependency manifests:

```sh
uv run --no-sync --with openapi-spec-validator==0.7.2 --with jsonschema==4.23.0 python tests/management_api_contract.py --full
npm exec --yes --package=@redocly/cli@1.34.3 -- redocly lint docs/architecture/management-api/openapi.yaml --config docs/architecture/management-api/redocly.yaml
```

Generate the TypeScript contract into an owned temporary directory, copy
`tests/fixtures/management_api/consumer.ts` beside it and typecheck both.
Export `CHECK_DIR` as an owned temp path before running:

```sh
export CHECK_DIR="$(mktemp -d)"
cp tests/fixtures/management_api/consumer.ts "$CHECK_DIR/consumer.ts"
npm exec --yes --package=openapi-typescript@7.6.1 -- openapi-typescript docs/architecture/management-api/openapi.yaml -o "$CHECK_DIR/management-api.generated.ts"
npm exec --yes --package=typescript@5.7.3 -- tsc --strict --noEmit --lib ES2022,DOM --moduleResolution node "$CHECK_DIR/consumer.ts"
rm -rf "$CHECK_DIR"
```

The consumer imports only generated types. CLI request and response fixtures name
the same OpenAPI operation IDs and are checked by the Python suite.
No generator output or package installation belongs in tracked shared directories.
Tests run with synthetic clocks and data, no listener, fake execution observations
and no external service access. Lint/generator tool acquisition can use the network.

These contracts feed #226, #196, #205, #211 and #223.
Required later checks include real handler conformance, durable deduplication across
crashes, local/remote authorization parity, TLS/proxy boundaries, cancellation of
owned processes, consumer realtime and typed-decision parity, state migration,
native targets and release privacy inspection. This contract supplies none of those
implementation, hardware, performance or installed-client claims.
