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
supports v1 negotiation, local node and deployment inventory reads, settings, operation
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
An apply is not dispatched as a start. The lifecycle owner's `execute` hook
must revalidate the persisted intent under its lifecycle lock before any apply
effect. A review rejection records a rejected operation; after an effect is
attempted, the owner must report its outcome through lifecycle observation.
The default hook refuses apply. The HTTP fixture exercises this boundary using
the shared `EngineEvidenceV1` provider type.

For apply, the management service computes the plan rather than accepting a
plan from the lifecycle adapter. The adapter supplies node-resolved facts:
installed engine evidence, artifact digests and revisions, selected device,
affected allocations, and the unloads chosen by measured safeguards and
policy. `EngineManager::deployment_evidence` reads the selected installation
and refuses changed executable or companion bytes. The private binding covers
these facts without incorporating timestamps or advisory estimates. A currently
advertised feature does not require execution evidence unless the plan relies
on a verified result. The service checks the binding at approval and again
before dispatch; the adapter must repeat that check under its effect lock.
The review and configuration writes are unavailable when no work owner is
attached. The normal binary does not supply a deployment lifecycle owner. Live process
recovery, dashboard credential integration, native trust, and inference streaming
are separate work.

Deployment inventory reads return applied and proposed snapshots separately. A
saved snapshot does not prove a process is running or unloaded; inventory
reports `unknown` until a lifecycle observation is available. Create, proposal
replacement, and discard share the durable management command ledger. The
registry reserves instance IDs and aliases from both snapshots but does not
claim artifact IDs, so independent deployments can reference the same weights.

The work owner checks installed content and engine compatibility before a
configuration is saved. A proposal does not change applied configuration. To
change membership, the owner must confirm the unit is unloaded. A queued,
running, or stopping operation prevents further proposal edits. A successful
apply promotes the proposal in the same transaction that records operation
success. A cancelled, rejected, or failed apply leaves the proposal available
for inspection and a new review. These transitions do not claim that a failed
runtime replacement restored an earlier process.

`POST /api/v1/deployments/{id}/proposal/restore` takes an earlier applied
`revision` and the current `If-Match`. It stages that configuration as a new
proposal, without changing the current process or applied revision. The
restored content and membership must pass the same checks as an ordinary
proposal. Proposals may also set an individual member's `enabled` flag;
omission means enabled. Saving a proposal does not change live routing.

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

`menagerie-core::engine_evidence::EngineEvidenceV1` is the shared portable
contract. `menagerie-daemon::engine_evidence::LocalEngineEvidenceProvider`
re-resolves and hashes the registered executable and companions for each
snapshot. A same-path replacement clears advertised and verified findings until
the installed bytes are verified again. The execution-evidence handoff is
described in [the node protocol](../architecture/node-protocol.md). The protocol crate maps
this value to a timestamped wire representation. The node exposes engine
inventory at `GET /api/v1/engines` and a single build at
`GET /api/v1/engines/{engine_build_id}`. Inventory is node-scoped, bounded, and
does not disclose local executable paths. Only one blocking scan runs at once;
if it is busy, retry the inventory request after a `503`. Job reads and
cancellation do not wait for an inventory scan.

The owner-only engine endpoints discover approved release recipes at
`GET /api/v1/engine-recipes?source=...`, start durable installation jobs with
`POST /api/v1/engine-installs`, and expose job state under
`/api/v1/engine-installs/{job_id}`. Install acceptance returns a durable
operation `Location`; an identical retry returns the original acceptance
without starting another job. All engine writes use a management key.
The engine manager keeps 256 recent jobs. Before eviction, the management
registry stores the terminal job with its operation, so old job links,
selected build references and cancellation preconditions remain usable.
Send the job's current ETag in `If-Match` to cancel it. `DELETE` returns 202
with `cancelling` if it won
the race with activation. If the job is already `committing` or terminal, it
returns that state without changing it. A successful install is digest-checked,
safely extracted and probed before activation. Restart recovers the outcome from
the committed selection; it does not replay a job or activate an orphaned tree.
Existing builds remain available for rollback. If installed bytes are missing
or damaged, rediscover and submit the same pinned recipe. A verified replacement
of the same identity keeps its references; different resulting bytes are a new
build and don't retarget references. `POST /api/v1/engines/{engine_build_id}/activate`,
`POST /api/v1/engine-rollback/{engine_family}`, and
`POST /api/v1/engines/{engine_build_id}/remove` use the store's reference and
integrity checks. Removal requires an empty body, a fresh management key and
the `If-Match` tag from the installed build detail. After an ambiguous response,
retry the same key and tag rather than sending a new request. A successful
removal and retry do not change the selection or remove another installation.

Release catalog data for llama.cpp and Prism is fetched only from the approved
source repository. Prism is a supplier of the same engine family. Recipes pin
asset URLs, sizes and SHA-256 digests; platform and CUDA driver checks filter
candidates before installation. SGLang has a help-only probe adapter but no
managed catalog.

To verify the [OpenAPI contract](../architecture/management-api/openapi.yaml)
against observed responses, capture the synthetic lifecycle test output in an
ignored or temporary file and pass it to the existing offline validator:

```sh
cargo test --locked -p menagerie-daemon local_engine_http_contract_covers_a_populated_install_lifecycle -- --nocapture > /tmp/menagerie-engine-contract.log
uv run --no-sync python tests/management_api_contract.py --engine-trace /tmp/menagerie-engine-contract.log
```

### Offline vLLM recipes

On Linux, a node operator can supply an approved wheel set under
`engines/wheelhouse/` in the Rust daemon's state directory. Include exactly one
vLLM wheel, its complete runtime dependency set, and one universal `pip` wheel
(`pip-…-py3-none-any.whl`) used only for installation. Use wheels compatible
with the target Python, architecture, CUDA line and GPU. The daemon does not
download Python or resolve dependencies over the network.

Place `manifest.json` next to the wheels. Its fields are `version` (the exact
vLLM wheel version), `platform` (`linux-x86_64` or `linux-aarch64`), `cuda`
(`"12"` or `"13"`), and `wheels`. Each wheel row contains the exact filename
as `name`, byte count as `size`, and lowercase hexadecimal digest as `sha256`
(without a prefix). Review the provenance and digests before placing the
manifest on the node. No wheel paths, URLs, or Python arguments are taken from
the management request.

Refresh `source=vllm` to list the compatible pinned recipe. Installation uses
`/usr/bin/python3` with the standard `venv` module to create a private
environment; the daemon need not run under Python. It checks wheel hashes and
archive layout, installs only the matching wheels without indexing or dependency
downloads, checks the installed dependency set and version, and probes the
relocatable launcher. The installed environment tree is fingerprinted as a
companion, so changing a Python module invalidates prior advertisements.
If a prerequisite fails, keep the existing selection, correct the wheel set
locally, and refresh before retrying.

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
Engine tests additionally cover pinned recipe selection, archive and executable
verification, interrupted installation recovery, side-by-side retention and
rollback. The Linux vLLM fixture uses a synthetic wheel installer and package,
not real pip, vLLM, or a GPU. These are not real LAN, deployment, GPU, migration,
or installed-client checks; native engine/accelerator acceptance remains separate.
