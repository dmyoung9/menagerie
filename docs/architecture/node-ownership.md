# Autonomous nodes and Rust boundaries

**Status: adopted for Menagerie 4.0; implementation evidence is separate.**
This record defines ownership and dependency direction. It does not claim that
the Rust core, LAN transport or platform packages are implemented.
[The delivery issue](https://github.com/dmyoung9/menagerie/issues/186) tracks
implementation and release evidence. The other architecture pages describe 3.x.

## Decision and scope

Use a Rust modular monolith with local SQLite. A standalone node needs no
account, coordinator, external database, broker, container or GPU. Keep the
React/TypeScript dashboard and client plugin. Python may run inside an isolated
ML workload; it is not required by the infrastructure core.

A **node** is one autonomous installation with a durable identity and one local
lifecycle owner. A **coordinator** manages fleet membership, routing and requested
changes. A **worker** is a node that grants a coordinator permission to request
local work. One worker can have one managing fleet in 4.0. These are capabilities,
not OS types, package names or mandatory processes. A coordinator can also execute
work through its own local node.

The node commits its configuration revisions, grants, artifact records, jobs and
process state. Only its lifecycle owner admits work or starts and stops owned
process trees. The coordinator cannot write a worker's registry, bypass its
admission checks or acquire a second process owner. Local operation remains
available after disconnection.

## Entities, identifiers and owners

Identifiers are opaque, typed and immutable. Names, aliases, addresses, paths,
PIDs and device indices are not identifiers. Node-local references carry
`node_id` and the object ID across boundaries. IDs survive rename and restart;
deletion leaves a revisioned tombstone and does not permit ID reuse. Configuration
revisions increase on the owning node, including restore and deletion. Telemetry
and process observations do not increase configuration revisions.

Here, **deployment** means a serving deployment/pool. A 3.x per-model deployment
is an **instance**. An **enrollment generation** is a node-issued version of
delegated membership authority; commands from an obsolete generation are rejected.

| Entity                    | Identity and meaning                                                                                                                  | Authority                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Node                      | `node_id`: durable installation identity, separate from its address and rotatable credentials                                         | Local node; fleet enrollment does not replace it                                              |
| Fleet and membership      | `fleet_id`, `membership_id`: coordinator's association with a node                                                                    | Coordinator owns membership; node owns the corresponding grant                                |
| Grant                     | `grant_id` and enrollment generation: principal, scopes and limits approved locally                                                   | Target node; rotation or revocation invalidates obsolete authority                            |
| Artifact                  | `artifact_id`: immutable content manifest and digests for bytes, not a mutable source URL                                             | Each node owns its verified local copy and references; identical content may be reused        |
| Model variant             | `variant_id`: immutable selection of weight format, precision, revision and required companion artifacts                              | One defining catalog or node publishes the manifest; each node validates its local resolution |
| Engine build              | `engine_build_id`: immutable executable/package digest, provenance, platform and advertised mechanisms                                | Node verifies the installed build; supplier name alone proves no capability                   |
| Runtime                   | `runtime_id`: installed execution environment binding an engine build and required dependencies                                       | Node owns installation and integrity; it is not a running process                             |
| Serving deployment / pool | `deployment_id`: revisioned serving unit with shared policy and one or more model instances; a native pool is one engine process tree | Node owns committed membership, policy and lifecycle                                          |
| Instance                  | `instance_id`: model variant plus captured configuration and API alias within exactly one deployment                                  | Owning node and deployment; files may be reused, lifecycle ownership may not                  |
| Allocation                | `allocation_id`: one admitted execution attempt for a deployment on one node, with process-tree identity and measured resource use    | Node lifecycle owner; a restart creates a new allocation                                      |
| Endpoint                  | `endpoint_id`: revisioned logical consumer address/model binding, distinct from an engine's private socket                            | One publishing node or coordinator owns routing; it does not own target processes             |
| Request                   | `request_id`: one inference execution on one selected node, correlated with the gateway's incoming request                            | Gateway owns route selection; target owns acceptance, execution and terminal result           |
| Job                       | `job_id`: durable progress and terminal result for a typed management operation                                                       | Executing node; coordinator retains a correlated view, not a competing result                 |

Each manifest or endpoint has one authoritative publisher. Other copies are
cached views, not independently editable authorities.

A command has an `operation_id` distinct from its job and any inference request.
The node deduplicates management commands by authenticated principal, enrollment
generation, operation ID and payload digest. A duplicate with different content
is rejected. An ambiguous acknowledgement requires status lookup, not a new
launch. Retention and expired-key behavior belong in the protocol contract.
Inference is never automatically replayed.

## Execution paths

Arrows show calls or streams, not shared database access. Each owner below is the
same node application service, whether reached in-process or over transport.

### Standalone

```mermaid
flowchart TD
    UI["Web or desktop dashboard"] --> API["Management REST"]
    CLI["HTTP CLI"] --> API
    API --> Local["In-process node adapter"]
    Client["Model client"] --> Gateway["Consumer gateway"]
    Gateway --> Local
    Local --> Owner["Local lifecycle owner"]
    Owner --> State["Local SQLite and artifacts"]
    Owner --> Engine["Engine process tree"]
    Engine --> Gateway
```

The daemon composes management, gateway and local execution. Desktop windows and
the CLI are clients, not process owners. Closing a window does not stop a pool.

### Coordinator with colocated execution

```mermaid
flowchart TD
    Management["Dashboard and HTTP CLI"] --> API["Management services"]
    API --> Fleet["Fleet requests and policy"]
    Client["Model client"] --> Gateway["Gateway"]
    Fleet --> Placement["Placement"]
    Gateway --> Placement
    Placement --> Local["In-process node adapter"]
    Local --> Owner["Colocated lifecycle owner"]
    Owner --> State["Local registry and artifacts"]
    Owner --> Engine["Engine process tree"]
    Engine --> Gateway
```

Colocated execution uses the same review, grant-scope and admission rules as
remote execution. It does not add an RPC hop or admit twice. “This machine”
selects only the current installation's local node, not every node in its fleet.

### Coordinator with a remote worker

```mermaid
flowchart TD
    Management["Dashboard and HTTP CLI"] --> API["Management services"]
    API --> Fleet["Fleet requests and policy"]
    Client["Model client"] --> Gateway["Coordinator gateway"]
    Fleet --> Placement["Placement"]
    Gateway --> Placement
    Placement --> Remote["Authenticated node adapter"]
    Remote --> Peer["Worker lifecycle owner"]
    Peer --> State["Worker registry, grants and artifacts"]
    Peer --> Engine["Worker engine process tree"]
    Engine --> Remote
    Remote --> Gateway
```

The coordinator authenticates the caller and selects an eligible target. The
worker independently checks its grant, revisions and live safeguards. Discovery
is not consent. LAN access requires explicit opt-in, TLS, authenticated identity
and separate management and inference permissions. No contract accepts arbitrary
shell commands or remote filesystem paths. The 3.x unauthenticated LAN dashboard
option is not the trust model for this remote path.

## Rust composition and dependency direction

Start with `apps/{daemon,cli,desktop}` and the existing `frontend/`. Application
entry points compose libraries; they do not contain domain rules. The CLI calls
management HTTP. The desktop bridge selects and connects to a daemon; it does not
supervise engines. Web assets use the same management contract.

```mermaid
flowchart TD
    Apps["apps: daemon, cli, desktop; frontend"] --> Inbound["REST, gateway and node protocol adapters"]
    Apps --> Wiring["Composition and platform selection"]
    Inbound --> Services["Application services"]
    Wiring --> Inbound
    Wiring --> Services
    Wiring --> Adapters["SQLite, OS, engine, hardware and network adapters"]
    Adapters --> Ports["Application-owned ports"]
    Services --> Ports
    Services --> Domain["Domain types and policy"]
    Ports --> Domain
    Inbound --> Contracts["Language-neutral schemas"]
    Inbound --> Domain
```

An arrow means “depends on”. Domain types import no HTTP stack, database driver,
OS service API, accelerator SDK or engine implementation. Application services
own interfaces for repositories, transactions, process supervision, artifact I/O,
capability evidence, time and transport. Concrete adapters implement these ports.
The composition root wires inbound adapters, services and concrete port adapters;
the dependency arrow does not describe runtime call direction. Language-neutral
schemas do not import Rust domain types. Inbound adapters own Rust codecs and
mapping between wire values and domain types.

Keep identity/policy, node lifecycle, provisioning, placement, fleet reconciliation
and gateway orchestration as explicit service boundaries. Fleet services submit
requests to the node port; they never mutate its repository directly. The local
adapter invokes that port in-process. The remote adapter serializes the same
operations. Both must pass one conformance suite with exactly one admission.

Use modules first. Extract crates when they enforce a boundary or allow useful
independent checks. This record does not require one crate per service or fix
crate names for the workspace bootstrap. Blocking storage and probes stay off
async executor threads. Bound queues, logs and probe deadlines so cancellation
and status can progress. Put required FFI in audited platform/provider modules;
safe Rust is the default. Unsupported operations return explicit evidence.

### Toolchain and replaceable interfaces

These are initial defaults from the delivery decision, not verified build claims.
The workspace bootstrap owns exact Rust versions, lockfiles, dependency policy,
linking assumptions and per-target build evidence.

| Default                                                                     | Reason and tradeoff                                                                                                         | Replacement boundary and cost                                                                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Rust with Cargo and a pinned toolchain                                      | Native infrastructure without a required Python runtime; compilation, FFI and cross-target packaging need separate evidence | Changing language affects the implementation, not the language-neutral contracts                                                      |
| Tokio and Axum                                                              | Shared async I/O and HTTP ecosystem; executor coupling and blocking work need care                                          | Keep them in adapters/composition; replacement changes handlers and task supervision, not domain policy                               |
| Serde codecs                                                                | Typed validation and explicit serialization; a Rust memory layout is not a protocol                                         | Version schemas and golden messages independently; replacement requires codec conformance                                             |
| Local SQLite                                                                | Transactions, optimistic revisions and simple standalone deployment; not a distributed database                             | Repository/transaction ports isolate SQL; replacement must preserve atomic history, revision and crash guarantees                     |
| TLS implementation selected behind transport ports                          | Remote identity and encryption are required; native linking, proxy behavior and platform trust vary                         | Replacing a TLS library must retain peer identity, grant checks and certificate policy                                                |
| Tauri thin desktop shell, subject to platform validation                    | Reuse the dashboard; native webviews and packaging vary by target                                                           | Replace the shell/bridge without changing node ownership or making a window the daemon                                                |
| Versioned REST/OpenAPI for management; independent negotiated node protocol | Preserve HTTP clients and consumer `/v1`; node streaming has different needs                                                | Node transport remains open between gRPC and HTTPS/WebSocket until proxy proof; codecs and cancellation semantics must survive a swap |

OS, CPU architecture, accelerator and distribution format are independent
dimensions. A CPU-only node or GPU-free coordinator is valid. Engine-advertised
features, successful execution, measured hardware and heuristic fit are different
evidence. Unknown is not zero or unsupported. Estimates advise users; they do
not reserve memory or veto launches. Measured headroom and temperature safeguards
remain local.

## Language-neutral workload boundary

A workload envelope contains a schema version, operation ID, authenticated
principal context, target `node_id`, enrollment generation, typed operation,
scoped object references, expected revisions, deadline/cancellation context and
correlation ID. A **plan token** is short-lived, node-issued proof of the reviewed
configuration, revisions, affected scope and unload consent. Reviewed mutations
carry this token and the payload digest. Credentials belong to the authenticated
channel, not the payload.
Protocol schemas define encodings, units, optional fields and unknown-field
behavior independently of Rust enums and structs.

| Typed family       | Operations and node-owned effects                                                                                                             |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Serving management | Review, apply, launch, stop, enable/disable and cancel queued application; bind exact deployment membership, configuration and unload consent |
| Serving execution  | Accept one request for one eligible instance, stream bounded response data, report terminal status and cancel that request                    |
| Provisioning       | Review a manifest, acquire/verify artifacts, install/verify an approved engine build, create/update a deployment and cancel the job           |

Provisioning uses approved source references, digests and target-owned storage
handles. It installs on the target, with verified local reuse before acquisition;
a shared cache is optional later. It cannot run caller-supplied shell or select
an arbitrary target path. Review reports required permissions, disk effects and
unload consequences. Each mutating step rechecks authorization and preconditions.
Partial provisioning reports retained verified content and unfinished work; it
does not promise an atomic rollback of external transfers.

Jobs distinguish queued, running, stopping and terminal states. Terminal outcomes
include success, failure, cancellation and rejection/conflict. “Cancel accepted”
is not “stopped”. Cancellation targets a command/job or request explicitly and
does not implicitly stop a deployment. Completion can win the cancellation race.
Loss of contact is an unknown observation, not proof of failure or cancellation.
After restart the node reconciles durable jobs with owned process identity before
reporting an outcome.

Evaluation, training, HA, federation and grouped multi-node allocations are future
consumers. They may add typed operations; they do not introduce a generic remote
executor. In 4.0 one inference request executes on one node. Automatic placement
selects among explicitly prepared equivalent copies; it does not distribute on
the first prompt or silently replay a failed stream. UI fallback never retargets
external clients.

## Reviewed launch through cancellation

The same pool follows these steps standalone, colocated or remote. “Target”
means the local adapter for the first two paths and the authenticated worker
adapter for the third. Only transport and the coordinator's routing view differ.

| Step                 | Standalone / colocated                                                                           | Remote                                                                        | Mutation authority                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1. Propose           | Management asks the local node to save a proposal against revision N                             | Coordinator saves a requested change and submits its expected worker revision | Node owns local proposal/commit; coordinator owns only its request record                                          |
| 2. Review            | Local node validates membership, captured settings, engine/artifact identity and current effects | Worker performs the same review and returns its plan                          | Target node issues a short-lived token bound to revisions, affected units and reviewed unload consent              |
| 3. Approve           | HTTP client returns the token and operation ID                                                   | Coordinator relays approval without expanding scope                           | Target node checks grant/generation, token, deadline and current preconditions under its lifecycle lock            |
| 4. Admit and launch  | Node commits the accepted job and admits one allocation                                          | Worker commits and admits; coordinator only observes                          | Target lifecycle owner serializes admission and starts the owned process tree; stale consent requires review again |
| 5. Observe           | Node records readiness, process identity and measured observations                               | Worker reports versioned status; coordinator updates its view                 | Target owns execution facts; gateway publishes only eligible ready routes                                          |
| 6. Serve             | Gateway selects the prepared instance and forwards one request                                   | Coordinator selects the worker; worker accepts once and streams upstream      | Gateway owns route choice; target owns request admission and execution                                             |
| 7. Cancel downstream | Client disconnect or explicit cancellation reaches the local request handle                      | Coordinator propagates request cancellation/deadline to the worker            | Target cancels engine work, releases request resources and records the terminal result                             |
| 8. Cancel upstream   | Local engine failure, node-local stop or deadline reaches the gateway and caller                 | Worker sends terminal failure/cancellation to coordinator, then caller        | Target owns the result; gateways close the stream without replay                                                   |
| 9. Stop the pool     | Explicit reviewed stop affects the whole pool, not just one member alias                         | Authorized coordinator requests stop; worker may also stop locally            | Target drains or interrupts only as approved, reaps the owned tree, then reports stopped                           |

Cancelling a queued apply before it begins leaves the saved proposal pending for
a new review. Cancelling a launch job after admission asks the same owner to stop
its allocation; it becomes cancelled only after cleanup. A completed launch is
not undone by a late cancellation: stopping it is a separate operation. Stopping
an allocation does not delete artifacts, configuration or history.

Cancellation propagates in both directions through local and remote adapters.
For a broken remote stream, the coordinator closes its downstream handle and the
worker bounds orphaned request work through a renewable request-session deadline.
The protocol must define this without requiring synchronized clocks. Durable
deployment ownership is not leased to the coordinator: loss of that session does
not unload the pool or stop unrelated local requests. Lost acknowledgements are
resolved through the original operation/request status, never a replacement
execution. If the engine cannot prove request cancellation, report uncertainty
and apply documented bounded cleanup; do not claim that a closed socket freed it.

## Fleet lifecycle and reconciliation

| Transition             | Required behavior                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pair / enroll          | Locally approve identity and scoped grants; coordinator records membership only after acknowledgement. Reject a second managing fleet until the first is explicitly detached                                                                           |
| Disconnect             | Mark remote observations stale/unreachable. Do not treat cached state as authority. Local serving, edits, stop and grant revocation remain usable                                                                                                      |
| Local edit             | Commit against the node's expected revision. Membership/configuration application still requires unloaded state or a freshly reviewed reload; retain proposals separately                                                                              |
| Remote edit            | Queue a requested change with base revision and enrollment generation. A queued request is not a node commit and confers no offline authority                                                                                                          |
| Reconnect              | Negotiate protocol and identity, then compare generation, revisions and tombstones. Resync missing history before proposing changes; never use unconditional last-writer-wins                                                                          |
| Conflict               | Node rejects stale base, invalid plan, unsupported operation or revoked scope. Coordinator can discard or rebase its request; only a new review can authorize new effects                                                                              |
| Revoke                 | Node invalidates the grant/generation and closes its management/inference sessions. Pending commands lose authority; active delegated requests are cancelled. Committed pools remain locally owned unless an explicit local stop policy says otherwise |
| Delete / detach        | Coordinator removes routing/membership and retains a tombstone; this is not worker data deletion. Node revocation prevents an offline former coordinator from returning with old rights                                                                |
| Delete local resources | Node requires explicit authorized scope and expected revision. Unload a deployment before deleting it; preserve shared artifacts and history unless separately selected and safe to remove                                                             |
| Re-enroll              | Explicitly approve a new membership/grant generation, even with the same fleet. Keep node and deployment IDs; reject old commands and refresh inventory before routing                                                                                 |

Deleting a disconnected coordinator membership cannot prove worker revocation.
Show that remote cleanup is unconfirmed; local worker revocation or an
acknowledged detach completes it. Deleting a deployment creates a node tombstone.
A later stale proposal cannot recreate it under the same ID.

### Offline incompatible change and recovery

1. The worker has pool P at revision 7. The coordinator queues a membership change
   based on revision 7, with a reviewed unload scope.
2. The link fails. Locally, the worker reviews and applies an engine/configuration
   change at revision 8. Its owner unloads/restarts the pool as approved. Local
   clients continue to use the committed configuration.
3. On reconnect, the worker rejects the queued revision-7 command and its old
   token. Revision 8 is authoritative even if the coordinator's request is newer
   by wall-clock time. No automatic unload or merge occurs.
4. The coordinator marks its request conflicted and fetches revision 8. The
   operator can discard the request or prepare a compatible proposal against 8.
   The worker can still reject that proposal for local policy or incompatibility.
5. Applying a compatible replacement requires a new worker review and explicit
   approval of its current effects. If the operator wants the prior settings,
   restore them as a new revision, not by decrementing the revision or replacing
   the registry.

If reconnect instead finds incompatible protocol versions, exchange no mutating
commands. Mark the peer incompatible, retain queued requests and local operation,
and offer a compatible upgrade or rollback using preserved state. A node rejects
an unreadable database layout before writes. Neither protocol recovery nor fleet
re-enrollment authorizes a destructive state conversion.

## Vocabulary and contract handoff

The [3.x overview](README.md) and [design decisions](decisions.md) remain behavior
references. Their names map as follows; this is not a database migration recipe.

| Existing term                                | 4.0 meaning                                                                                            |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Background service / `Manager`               | Daemon composition / node application service with one lifecycle owner                                 |
| Registry / `Store`                           | Node-local repository and transaction adapter; never a fleet-wide live SQLite file                     |
| Model file / installed model                 | Artifact copy; a model variant identifies the complete selected manifest                               |
| Engine / supplier / runtime installation     | Engine provider / provenance / verified engine build plus runtime environment; distinct from a process |
| Deployment / `deployment` record             | Model instance, including captured settings and alias; not an independent owner inside a native pool   |
| Pool / `deployment_set` / serving deployment | Serving deployment; a native pool owns its shared process tree and policy                              |
| Running pool / runtime session               | Allocation and its observations; saved runtime installation remains separate                           |
| API model ID / serving port                  | Public endpoint binding / private engine socket; neither is a stable entity ID                         |
| Pending change / reviewed plan / operation   | Proposal / node-issued consent token / typed command with a durable job                                |
| Host / server                                | Worker node / coordinator capability; “server” does not imply ownership of remote processes            |

[The node contract](https://github.com/dmyoung9/menagerie/issues/61) specifies
negotiation, deduplication, deadlines, stream cancellation and local/remote
conformance. [Management REST](https://github.com/dmyoung9/menagerie/issues/191)
specifies schemas, errors and legacy-route compatibility.
[Persistence](https://github.com/dmyoung9/menagerie/issues/192) owns transactional
revisions, history, tombstones and crash recovery.
[Host adapters](https://github.com/dmyoung9/menagerie/issues/193) own exclusive
daemon locks and safe process-tree identity across OS implementations.
[Hardware providers](https://github.com/dmyoung9/menagerie/issues/194) own bounded,
timestamped capability evidence. The
[workspace bootstrap](https://github.com/dmyoung9/menagerie/issues/189) can adopt
these dependency boundaries without waiting for exact crate extraction.

Required follow-on evidence includes identical local/remote adapter outcomes,
no double admission, stale-change rejection, duplicate-command recovery,
revocation, cancellation in both directions, crash reconciliation and incompatible
peer recovery. Use synthetic state, fake engines and mocked networks for these
contract checks. Native OS, TLS proxy, real-device, installation and performance
claims require their own evidence; this architecture record supplies none.
