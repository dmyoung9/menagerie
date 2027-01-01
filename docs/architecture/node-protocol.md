# Private node protocol, version 1

**Status: contract and synthetic proof for Menagerie 4.0.**
This protocol implements the boundary in [node ownership](node-ownership.md).
It is not management REST, a public inference API, or an enrollment service.
No production listener, credentials, engine adapter or Rust implementation is
provided by this change.

## Transport decision

Use HTTPS for bounded unary exchanges and WebSocket over TLS (WSS) for streams.
The colocated adapter calls the same node service without a network hop. Neither
adapter owns admission. Only the node lifecycle owner admits work.

The [proxy comparison](node-protocol-transport.md) gives the reference proxy
profile, executable proof and limits. This decision does not certify an installed
proxy. Native gRPC remains possible behind the transport port if an HTTP/2
end-to-end profile passes the same tests. Protobuf or a Rust enum is not the
authority for this contract.

## Encoding and negotiation

The [schema](../../tests/fixtures/node_protocol/schema.json) defines UTF-8 JSON
messages. The [golden exchange](../../tests/fixtures/node_protocol/golden.json)
contains synthetic examples. IDs are opaque ASCII tokens, at most 80 characters.
Names, addresses, paths, process IDs and device indices are not IDs.

Counters use JSON integers from 0 through 9007199254740991. Stop before overflow;
never wrap or round. Durations are integer milliseconds. Floats, duplicate JSON
keys, non-finite numbers and unrecognized fields are invalid. Object key order
does not matter. Array order does matter. Each message is at most 64 KiB before
decoding. Streams use at most 16 KiB per data frame and 32 outstanding frames.
Backpressure must leave a separate bounded control lane for cancellation and
status. Exceeding a bound returns `overloaded`, not an unbounded queue.

The sender first sends `hello` with explicit supported versions and required
features. The receiver chooses the highest common version. Version 1.0 is the
supported older version. Version 1.1 adds provisioning. A 1.0 connection cannot
use those operations. There is no optimistic downgrade after negotiation.
An incompatible version or missing required feature ends negotiation without
inventory, jobs or mutations. The receiver does not interpret a future command
as a similar known command.

Unknown fields are rejected, including nested mutation fields. Future optional
observations must use a new negotiated version or feature; they must not change
the interpretation of an existing command. Required features are exact tokens.
The proof advertises `core` and, on 1.1, `provisioning`.

## Identity and authority

The transport authenticates a principal before `hello`. Credentials are not JSON
payload fields. Production enrollment (#206) must bind this principal and pinned
node identity to the approved grant. Never trust a caller's forwarded identity
header merely because TLS terminated at a proxy.

`welcome` returns these distinct values:

| Field | Owner and lifetime |
| --- | --- |
| `node_id` | Installation identity; survives address, credential and fleet changes |
| `boot_generation` | Node-issued persistent counter; increases before service after restart |
| `session_id` | Fresh negotiated peer session; a new hello invalidates the previous session |
| `enrollment_generation` | Node-issued persistent authority counter; increases on revoke and re-enrollment |
| `inventory_revision` | Node-wide committed inventory sequence; not a telemetry sequence |

One logical session can carry HTTPS control exchanges and a WSS data connection.
It is not a TCP connection ID. Reconnect negotiates a new logical session before
resuming work. Keep status and cancellation available on the control connection
when data transmission is backpressured.

Pin the expected `node_id`; do not silently accept a replacement node at an old
address. A coordinator must reject two live owners claiming one node ID. A node
has at most one managing fleet. A new managing fleet requires explicit local
detach and approval. The simulator models approval, not credential issuance.

Every command binds version, node, session, boot generation and enrollment
generation. The node checks the current authenticated grant on every exchange.
A new connection is not renewed authority. An old session or generation cannot
submit, cancel, renew or read. Re-enrollment preserves resource IDs and history.

Grants contain explicit node-local object IDs and separate capabilities:
`inventory.read`, `status.read`, `status.read_prior`, `deployment.manage`,
`provision.engine`, `provision.artifact`, `inference.execute`, and
`operation.cancel`. A capability does not imply another capability. Status and
cancellation must also match the recorded target object. A local service caller
receives an explicit local grant; it does not bypass policy. “This machine”
selects the colocated node ID, not all workers in a fleet.

Protocol features and grant capabilities do not prove engine support.
`capabilities.get` returns separate, scope-filtered observations with
`supported`, `unsupported` or `unknown` findings and an evidence source.
Engine help, observed execution and local policy are different evidence.
An absent finding means unknown, not zero or unsupported. These snapshots have
a session-local sequence; they do not change configuration or inventory revisions.
Discard observations from an obsolete session. The proof returns only synthetic
unknown findings and makes no engine or hardware support claim.

Engine evidence uses the shared `EngineEvidenceV1` core value and its
`EngineEvidenceResponse` wire mapping. The mapping reports node ID and enrollment
generation, an immutable build ID, and a manifest with supplier/release
provenance, target platform, package digest, executable digest, companion
digests, and advertised mechanisms. Each mechanism has separate advertised
and verified findings. Verified findings include the exact executable and
companion digests plus any relevant device, driver, runtime, and workload
scope. The wire representation uses SHA-256 strings and Unix-millisecond
timestamps; missing timestamps remain absent. The local management API includes
this snapshot in engine inventory responses. Owner-only catalog, install,
activation, rollback, and reference-safe removal operations remain on the
executing node; a remote coordinator cannot provide an executable or arbitrary
command line.

The node resolves and hashes installed files for each snapshot. Replacing an
executable or required companion invalidates the old help and execution
findings, even if its path, release label, or registry ID stays the same.
Execution observations are held on the executing node for the current daemon
process, keyed by node, enrollment generation, build and physical installation.
Eviction or restart makes an observation unknown. A snapshot with unreadable
or changed bytes clears the old execution observations; repair starts with a
new physical installation. Scope includes the observed device, driver, runtime
and workload, so an observation isn't proof for another context.

The runtime lifecycle obtains the registered installation's provider from
`EngineManager::execution_provider` when it pins the selected build. It keeps
that handle and the launch fingerprint until it can call `record_execution`
off the async worker with the exact exercised mechanism, scope and outcome.
The Rust managed runtime lifecycle (#201) must wire this handoff to ordinary
engine execution; installation and help probes do not call it. Transient
failures such as out-of-memory do not establish incompatibility. This evidence
does not gate normal launch when a current advertisement is available.

## Revisions, inventory and reconciliation

Each object reference contains `node_id`, `kind` and `id`. The node commits object
revisions and a node-wide inventory revision. Deletion increments both and leaves
a tombstone. IDs cannot be reused. Operational job progress, heartbeats and
request samples do not change configuration revisions.

`inventory` is a full, scope-filtered snapshot, not a patch. Its revision is the
node-wide high-water mark, even when filtering removes rows. An authenticated
view is bound to node, enrollment generation and the exact grant. On grant change
discard that view before applying another snapshot. Within that view, discard
older snapshots. Equal revisions must have identical rows. A conflicting equal
revision is a protocol error. A gap is safe because the snapshot is complete.
Tombstones remain in full snapshots; a future compaction protocol must first
define a reset watermark. Do not infer deletion from a partial transport frame.

A coordinator's queued edit contains its base object revision and original
enrollment generation. It is not a worker commit. After reconnect:

1. Authenticate and negotiate a fresh session.
2. Fetch a complete inventory, including tombstones.
3. Resolve ambiguous operations by their original IDs.
4. Compare queued bases with the worker's current revisions.
5. Reject stale edits with `revision_conflict`; retain local work.
6. Rebase only by a new review and new explicit approval.

No wall-clock last-writer-wins rule exists. A restore creates a new revision.
Neither reconnect nor re-enrollment imports an old snapshot over current state.
Protocol migration means negotiated encoding changes with preserved identity,
revisions, operation fences and grants. Database and 3.x migration remain #195.
An unreadable state layout is refused before writes. The simulator's layout
upgrade is synthetic; it is not evidence of a real registry migration.

## Typed operations

A `command` has an `operation_id`, correlation ID and an operation. Its `target`
is a scoped reference. `expected_revision` is mandatory. Zero means “not yet
created” for provisioning; it does not mean “ignore revisions”.

| Kind | Permission | Meaning |
| --- | --- | --- |
| `review` | Permission of the proposed effect | Validate the exact effect and return a node-issued plan |
| `deployment.apply` | `deployment.manage` | Apply the captured configuration digest to an unloaded unit |
| `deployment.launch` | `deployment.manage` | Admit one allocation for the reviewed unit |
| `deployment.stop` | `deployment.manage` | Stop the complete reviewed unit, not an individual alias |
| `engine.install` | `provision.engine` | Verify and install an approved build manifest |
| `artifact.acquire` | `provision.artifact` | Acquire and verify one immutable content manifest |
| `serve` | `inference.execute` | Accept one request for one prepared instance on this node |

Review returns a short-lived opaque plan token bound to principal, enrollment
generation, operation digest, expected revisions, full affected scope and unload
consent. The token's expiry uses the node's monotonic clock. The reviewed command
repeats the exact effect and adds the token. Under its lifecycle lock the node
rechecks authority, revisions, plan, loaded state and measured safeguards before
committing acceptance. Reusing a token for another effect fails.

The proof uses one-instance fake deployments. Its apply path requires unloaded
state. It does not implement multi-unit reload. Production review must enumerate
every affected unit and verify its revision and consent; a token alone must not
be used as blanket unload permission.

Provisioning accepts only approved `source_id`, manifest SHA-256 and a
node-issued `storage_handle`. No operation accepts a shell, argument vector,
remote path, arbitrary URL or caller-selected executable. Production services
resolve handles locally, recheck each step and verify content before promotion.
Partial results retain verified artifacts and report unfinished steps. The proof
models status only; it performs no acquisition or installation.

Serving uses a stable `request_id`, bounded input, runtime budget and renewable
request lease. Version 1 encodes `input` and stream data as bounded UTF-8 text;
binary and multimodal payloads require a separately negotiated extension.
It does not provision on the first request. A `stream` frame has a
request ID, monotonic sequence and data or terminal state. A cursor detects gaps;
it does not authorize inference replay or promise data resumption. Replica
eligibility and grouped allocation are future negotiated extensions, not v1
operations. Resource estimates never reserve memory or reject admission.
Measured headroom and temperature protection remain the node's responsibility.

## Deduplication and ambiguous outcomes

The node commits a durable receipt before side effects. Its primary key is
authenticated principal, enrollment generation and operation ID on this node.
It also retains a node-wide operation-ID fence. The fence prevents an old intent
from executing again under a new grant. A conflicting payload returns
`duplicate_conflict`. The digest covers the operation including plan token, not
session, correlation ID or delivery budget. The canonical digest is SHA-256 of
UTF-8 JSON with keys sorted by Unicode code point, no whitespace, unescaped
Unicode and only the bounded integer types specified above. No Unicode
normalization occurs.

An identical duplicate returns the original receipt; it does not run admission
again. A different ID against an active deployment returns `already_running`.
Rejected commands have no side effects. A definitive rejection can be corrected
with a new ID; lost contact is not a definitive rejection. An authenticated,
object-scoped rejection retains its digest and rejected status. Reusing its ID
with different content fails. Malformed or unauthorized messages cannot consume
another caller's operation IDs.

The caller records an ID before sending. Lost acknowledgement means `unknown`,
not failed. Query `status` for the original ID after a fresh session. Never create
a replacement launch or inference request automatically. Inference receipts
permit status lookup and duplicate rejection, not execution replay.

Full results are retained for at least seven days after terminal state, measured
by node-local time; clock uncertainty extends retention. Compact operation-ID
fences remain for the life of the node identity. After full-result expiry return
`operation_expired`, never treat the ID as unused. Bound storage with admission
backpressure, not by dropping fences. The proof expires results explicitly.

Re-enrollment does not make an ambiguous operation safe to resend. A current
grant needs `status.read_prior` plus object scope to query an earlier generation.
Old credentials remain invalid. Reissuing the old ID returns
`generation_conflict`, even with identical content. If the prior result is
expired or uncertain, require local inspection and a separately reviewed
operator decision; do not retry automatically with a fresh ID.

## Status, deadlines and cancellation

Jobs have `queued`, `running`, `stopping`, `succeeded`, `failed`, `cancelled`,
`rejected` or `uncertain` states. State is durable. `uncertain` requires owner
reconciliation, not speculative restart. The simulator persists receipts,
allocations and counters, and marks interrupted nonterminal work uncertain on
restart. Real process-identity reconciliation remains #193 and #201.

The sender supplies a remaining `budget_ms`, never an absolute timestamp. It
subtracts elapsed time on its own monotonic clock before every hop. The receiver
starts its own monotonic timer on receipt. A zero budget rejects new work. This
bounds work after receipt, not time spent in an unbounded network partition.
The sender must not queue an expired command for later delivery.

`heartbeat` renews connection liveness, not authority or deployment ownership.
No heartbeat for 15 seconds makes a peer observation stale. It does not stop a
pool. Heartbeats do not extend a request's lease.

Serving has an independent lease of at most 5 seconds, renewable only by a current
authorized session while the request is active. Each renewal uses a fresh
strictly increasing sequence; reordered or duplicate renewals cannot extend
work. The initial lease and total runtime budget use node-local monotonic time.
Neither renewal nor heartbeat can extend the total runtime budget. A broken
connection eventually cancels orphaned delegated requests but leaves committed
pools and local requests intact.

An explicit cancellation names the original operation ID and recorded object.
It requires `operation.cancel` and the original effect's object scope.
`stopping` means cancellation accepted, not cleanup complete. A terminal result
can win the race and is immutable. Cancelling a launch in progress stops only
its own allocation; cancelling a finished launch does not stop the pool.
A request deadline, engine failure or local stop propagates a terminal frame
upstream. Client cancellation propagates downstream to the same owner.
If cleanup cannot be proved, report `uncertain` and escalate bounded cleanup;
do not report cancellation merely because a socket closed.

After a node restart, old monotonic deadlines are unusable. Reconcile interrupted
work before reporting a terminal result or accepting a request renewal.

## Errors and delivery ownership

`error` contains a stable code and correlation ID, never credentials, arbitrary
exception text or private paths. `invalid_message`, `incompatible`,
`unsupported`, `identity_mismatch`, `stale_session`, `revoked`, `forbidden`,
`revision_conflict`, `deleted`, `invalid_plan`, `duplicate_conflict`,
`generation_conflict`, `operation_expired`, `not_found`, `already_running`,
`deadline_exceeded` and `overloaded` are distinct. A transport failure is not
one of these authoritative node results. An error does not grant retry consent.

#226 consumes this boundary for the first runnable node. #206 supplies production
identity and grants; #207 supplies discovery without authority; #208 supplies
reconciliation. #191 owns management REST and its legacy compatibility policy.
This change alters none of the surfaces in the
[3.x baseline](../maintainers/compatibility-baseline.md).

## Run the proof

```sh
uv run --no-sync python -m pytest -q tests/test_node_protocol.py tests/test_node_protocol_proxy.py
```

The same behavioral tests run against colocated and JSON-round-trip remote
adapters. Two independent workers use temporary roots and fake engine state.
The proxy test uses ephemeral loopback TLS only. No real registry, external
service, model, runtime, LAN device or production credentials are used.
These results are not live fleet, native platform, performance or security
acceptance. The transport reference lists the remaining manual checks.
