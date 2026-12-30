# Run the disposable Rust node demonstration

This contributor check runs the first narrow Rust node path: one revisioned
deployment, one reviewed launch, one fake engine, and one stream. It is not an
installation guide or evidence of standalone parity, a real LAN, production
authentication, installed artifacts, or model behavior.

## Run

From the repository root, with the pinned [Rust build tools](rust-bootstrap.md),
a native C compiler and Python 3.12 or newer:

```sh
cargo run --locked -p workspace-check -- build && python3 scripts/rust_node_demo.py target/release --repeat 5
```

On Windows use `py -3` if that is how Python is installed. The native C compiler
builds bundled SQLite; the daemon does not load a system SQLite or require
Python. The Python standard-library harness runs a separate coordinator process
and starts both daemons and their synthetic engine tree without a runtime `PATH`,
Python environment, model library, or personal state. It binds OS-assigned
loopback ports and deletes only its own temporary directory. Do not start the
daemon's internal demo subcommands on a real registry. The harness consumes the
synthetic process credentials through pipes, not terminal output. The ordinary
`/ready` bootstrap and its smoke check are unchanged.

An existing release build can be checked without recompiling by passing its
binary directory to the script. `--repeat 1` is useful for a functional check.
Use the release helper's remapped build and `workspace-check inspect` for
runtime-import evidence, not an unrestricted debug binary inspection.

## What fails the check

- An unknown or stale reviewed plan starts an engine; retrying an accepted
  management key creates another operation or runs another engine. The check
  uses the [v1 REST paths](../architecture/management-api/README.md) and verifies
  the original receipt after restarting the node. The owner records the
  operation and job in SQLite before invoking the process adapter.
- The public payload/scope digests differ from their documented recipes, a
  same-revision fake engine-evidence replacement is admitted, a proposal cannot
  round-trip the configuration returned by `GET`, or a reviewed stop omits the
  pool from its calculated unload effect. The node unit test changes only the
  node-owned fake provider between validate and execute and requires
  `409 plan_invalid` with zero launches; the harness asserts start/stop wire
  effects and the proposal's GET → rename → PATCH path.
- Closing a client with work in flight doesn't terminate the actual upstream
  request on time, or either side keeps the request active. The fake engine
  reports its own execution count and exit reason. The gateway signals client
  EOF explicitly; an upstream timeout, I/O error, or bare transport close
  does not count as client cancellation.
- Reviewed stop fails to reap the cooperative synthetic process tree or
  release its listener, or final shutdown leaves a node or coordinator listener.
- Cutting the coordinator's loopback relay breaks the local API, restart loses
  the locally committed proposal, or the old coordinator revision can overwrite
  it. The check negotiates a new [node-protocol](../architecture/node-protocol.md)
  session after reconnecting, verifies the current inventory revision, and
  submits the queued `deployment.apply` with its original revision.

SQLite owns the register, boot generation and receipts. The node serializes
deployment changes and admission through a bounded owner queue. The fake engine
is a real subprocess tree with cooperative pipe-based shutdown. This is not
platform containment for arbitrary descendants or proof of crash recovery for
external engines. Remote apply admission, general negotiation, production TLS,
gateway compatibility, and the full lifecycle API remain separate work.

## Report the result

Record the exact SHA, target, compiler and build profile. The script reports
minimum, median and maximum across runs:

- Startup is spawn through the first authenticated status response. Idle RSS
  comes from Linux `VmRSS` after a second without application requests; it
  includes shared pages and is omitted on other hosts.
- Binary size is the daemon file length in bytes. Report whether it is a
  remapped, stripped release build.
- A fresh management round trip includes creating a loopback connection.
  Coordinator hello includes the extra loopback relay hop; it is not a TLS
  handshake or an isolated TCP connect measurement.
- Client disconnect and confirmed cancellation both start at the same instant,
  immediately before transport shutdown. Confirmation ends when the harness
  receives status showing both sides idle and the upstream client-disconnect
  exit reason, within 1.5 seconds of transport shutdown. It includes status
  request and sampling overhead; it isn't a scheduler-only latency.

Attach sanitized numbers and limitations to the release evidence issue.
Use the [paired idle baseline replay](rust-baseline-replay.md) for comparable
3.x boundaries; don't call the synthetic stream an inference benchmark.
Distinguish native runs from build-only and untested targets, and record any
bundled SQLite build or packaging friction observed on the tested target.
