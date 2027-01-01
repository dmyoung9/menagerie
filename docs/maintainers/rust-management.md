# Rust management daemon

This contributor reference describes the Rust daemon on the `4.0` development
line. It is not an installation, migration, or runtime launch guide.

## Local state and listeners

The normal entry point requires an explicit loopback `--listen` address. Use
`--state` to create a new directory or `--resume-state` to reopen this Rust
layout. Resume recognizes only its own versioned SQLite layout and takes the
same exclusive owner lock as first launch. It does not open or import a 3.x or
demo registry. Put test state on a local volume in a per-user private directory.
On Unix the daemon creates the state directory and management token with owner
permissions. On Windows use a state location that inherits the intended user's
private ACLs.

Use `--assets` to point at a built dashboard directory. Missing assets return the
legacy `503` JSON message at `/`; health and management do not require assets.
This does not verify a complete dashboard journey. The legacy status shape is
retained, but unimplemented telemetry and consumer service are not inferred.
Optional `--lan-listen` is for the legacy dashboard only: it has no login or TLS
and must not be exposed publicly. It cannot reach v1 management, inference, or
local shutdown. Its legacy CSRF token cannot authenticate against the loopback
v1 surface.

Local v1 authentication uses the current process credential in
`management.token` inside Rust state; only local owner processes should read it.
Legacy `/api/status` carries a separate compatibility CSRF token, not the v1
credential. Restart invalidates the old process credential. The implementation
supports v1 negotiation, local node and empty inventory reads, settings, operation
receipts, job reads, cancellation, and operation events. Settings writes share the
same revision history: v1 `history_days` maps to legacy `summary_days`, while
legacy-only keys survive a v1 edit.

An optional proxy listener is a daemon composition interface, not a production
CLI option. It requires an explicit loopback upstream peer, HTTPS authority, and
a verifier for bearer identities. It never inherits loopback owner authority.
Only the read permissions supplied by the verifier are exposed in this slice.
Issuance, revocation and production remote pairing require the trust implementation.

## Durable work and recovery

The application submits typed records to one bounded SQLite worker. Admission
commits the management key, immutable acknowledgment, operation and distinct job
identity, consumed approval, and initial event together. No work can dispatch
before that commit. Identical retries reauthorize against the current caller and
return the original acknowledgment and scoped `Location`; a changed binding
conflicts. Uncommitted work has no receipt. Raw request bodies and credentials
are not stored as command records.

The work owner performs and observes effects outside the storage worker. On
restart the daemon asks it about unresolved jobs instead of dispatching them
again. The original receipt stays usable even when a current status read returns
`503`. A deadline requests cleanup; it is not a cancellation result. Cancellation
stays `stopping` until the owner confirms cleanup or completion wins. Operation
events are read on demand from a bounded durable journal. Once a subscriber falls
behind the stream limit, it must refresh inventory rather than blocking the
lifecycle worker.

The production binary does not attach a deployment work owner or advertise
deployment or consumer execution. The normal daemon composition is exercised with
a controllable provider in tests on the normal reviewed routes, not on a
demo-only API. `POST /api/v1/deployments/{id}/validate` asks an attached work owner
for a read-only, revision-checked plan. `start` and `apply` submit approval through
the same durable admission path with distinct operation kinds. The owner retains
its private binding and revalidates it immediately before admission; the plan
includes its effect summary and mutable revisions.
The route is unavailable when no work owner is attached, and the normal binary
still has no deployment inventory or lifecycle implementation. Live process
recovery, dashboard credential integration, native trust, and inference streaming
are separate work.

The Rust registry can store applied and proposed deployment snapshots separately.
It keeps revision history and reserves instance IDs and aliases from both
snapshots. Installed artifact IDs are references, not ownership claims, so
independent deployments can reference the same weights. Proposal edits do not
change the applied snapshot; discarding a proposal releases only its claims.
Before changing membership, the lifecycle caller must confirm that the unit is
unloaded under its lock. Registry validation checks structure, not installed
content or engine compatibility. These registry operations are not yet exposed
as deployment configuration routes.

The disposable node demo preserves the management API's public digest recipes:
the payload covers node, deployment, revision, review and configuration; the scope
covers node, revisions and calculated effects. The demo's node-owned fake evidence
provider is re-read at execution and its engine fingerprint, artifact snapshot and
membership are bound privately to the token. Replacing the fake engine fingerprint
without editing configuration or revision rejects the reviewed start before launch.
Calculated affected and unload effects use deployment references; a stop includes
the pool in its unload effect while caller-supplied unload consent remains separate.
This validates the binding rule only. It is not a production engine provider or a
deployed configuration workflow; production evidence must come from the node-owned
engine evidence contract.

## Verify

```sh
cargo test --locked -p menagerie-daemon --test http_boundary
cargo test --locked --workspace
cargo run --locked -p workspace-check -- policy
```

The tests use temporary state, synthetic identities and ephemeral loopback
sockets. They cover failed commit, loss of acknowledgment, concurrent retry,
restart before dispatch and after an effect, cancellation and stream backpressure,
settings compatibility, and listener isolation. On Unix the suite also exercises
the proxy boundary through a disposable, certificate-verified TLS connection
using Python 3 and `openssl`. The upstream policy checks run on all targets.
These are not real LAN, deployment, GPU, migration, or installed-client checks.
