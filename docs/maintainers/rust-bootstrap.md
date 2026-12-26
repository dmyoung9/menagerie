# Rust builds and smoke checks

This contributor reference covers Rust builds and the disposable smoke. It is
not a 4.0 installation guide. See [Rust management daemon](rust-management.md)
for the HTTP boundary and conformance checks. The Python daemon, CLI, wheel,
installers, dashboard and plugin keep their existing shipping path.

For the two-node checkpoint, see [Run the disposable Rust node demonstration](rust-node-demo.md).

## Build

Use Rust 1.95.0, including Cargo, rustfmt and Clippy. `rust-toolchain.toml` pins
the toolchain for rustup users. A distribution toolchain with the same compiler
version also works. A C compiler and platform linker are required for bundled
SQLite: a native compiler on Linux, Xcode Command Line Tools on macOS, or MSVC
Build Tools on Windows. Building the daemon does not require Python, Node, an
external database or an accelerator. The Unix disposable TLS test uses Python 3
and the `openssl` executable; neither is part of the daemon.

Run from the repository root:

```sh
cargo fetch --locked
cargo fmt --all -- --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo run --locked -p workspace-check -- policy
cargo run --locked -p workspace-check -- build
cargo run --locked -p workspace-check -- smoke target/release
cargo run --locked -p workspace-check -- inspect target/release
```

Dependency acquisition can use the network. After `cargo fetch --locked`, set
`CARGO_NET_OFFLINE=true` to prohibit dependency downloads, including nested Cargo
commands. Tests and the
smoke do not contact external services. `inspect` requires `ldd` on Linux,
`otool` on macOS, or `dumpbin.exe` in an MSVC developer environment on Windows.

`Cargo.lock` fixes the dependency graph. Workspace manifests declare shared
dependencies in one place. Use `--locked` in builds and CI. Review lockfile
changes together with licenses, native linking, build scripts and features.
The build helper remaps checkout, home and Cargo-cache paths in Rust diagnostics
embedded in release executables. Pass a target triple after `build` to select an
explicit target. It preserves existing Rust flags and uses Cargo's encoded flag
format for paths with spaces. Use this helper before runtime-import inspection;
plain Cargo builds can embed local paths even with debug information stripped.
Pin the compiler, target, linker, C compiler and build flags when comparing
artifacts. The lockfile alone does not promise byte-identical executables.
Do not replace the installed Python application to try this bootstrap.

## Run the disposable smoke

The `smoke` command locates the two release executables in its argument directory.
It does not invoke an interpreter. It performs these steps:

1. Create a temporary parent directory.
2. Check refusal of existing state, a non-loopback listener and an occupied port.
3. Check that refusal preserves a synthetic file and does not create refused state.
4. Check that the CLI rejects a non-loopback IP literal without connecting.
5. Start the daemon with a new child state directory and `127.0.0.1:0`.
6. Read the selected loopback address from the daemon's JSON startup event.
7. Run `menagerie-http ready ADDRESS` against `/ready`.
8. Wait one second with no application requests and sample resident memory.
9. Send `shutdown` and close the daemon's private stdin pipe.
10. Require successful exit, a released listener and removable state.

The child environment has no `PATH`, Python environment or user-state variables.
It retains only `SystemRoot` for the Windows loader. The harness has startup,
client and shutdown deadlines. It kills and reaps children on failure. Temporary
state is removed on success and on ordinary error unwinding. Forced termination
of the harness can leave a temporary directory; remove only that run's known
directory after confirming its children have exited.

Use `--state NEW_DIRECTORY` and `--listen ADDRESS` for a fresh run. There is no
default state location or listener. `--state` rejects existing directories,
including empty ones. For restart tests only, `--resume-state RUST_DIRECTORY`
explicitly reopens the versioned Rust registry created by a previous run. It
refuses an incompatible layout or a directory already owned by another daemon.
Do not point either option at 3.x state or the disposable demo's state.
A failed first startup can leave a directory that cannot be resumed; use a new
directory for a fresh run.

`GET /ready` runs a bounded probe through
the SQLite owner's thread. Failed or saturated probes return HTTP 503 with
`{"ready":false}`. Successful probes return HTTP 200 with `{"ready":true}`.
The startup event reports a bound listener, not successful HTTP readiness.
The CLI requires HTTP success and a true readiness value. It disables proxies
and redirects and has a request timeout.

The daemon accepts Ctrl+C and, on Unix, SIGTERM. `--shutdown-stdin` also permits
the supervising smoke to stop it without a network mutation endpoint. Do not
enable that option when stdin is shared with another application. Shutdown drops
the HTTP state and joins the SQLite thread before successful process exit.
Production service recovery and process-tree ownership remain separate work.

## Dependency and safety boundaries

| Package                 | Allowed direction                                                  |
| ----------------------- | ------------------------------------------------------------------ |
| `crates/core`           | Standard library only; no serialization, HTTP, OS or SQLite driver |
| `crates/protocol`       | Core types and Serde; bootstrap wire types only                    |
| `apps/daemon`           | Core, protocol, application ports and concrete HTTP/storage adapters |
| `apps/cli`              | Protocol and an HTTP client; no database or daemon imports         |
| `tools/workspace-check` | Contributor policy and disposable verification                     |

The small adapters stay in the daemon until a reusable boundary requires
extraction. `apps/desktop` is not created: the thin desktop shell belongs to its
own implementation. The wire contracts live in the architecture documents, not
in the bootstrap smoke. The Rust registry layout is separate from 3.x state.

Every workspace package inherits `unsafe_code = "forbid"` and
`unused_must_use = "deny"`. Clippy also denies undocumented unsafe blocks and CI
denies all warnings. The safety regression test creates an isolated Cargo probe
with the actual workspace lint policy. It requires compilation to fail for an
unsafe block and an ignored fallible result. There is no handwritten FFI.
Any future FFI boundary requires a separately reviewed policy change, a narrow
adapter and documented safety invariants; an inline `allow` cannot override
`forbid`.

The core hardware module defines portable evidence and provider contracts. The
daemon runs probes off the async executor, bounds callers' waits, and caps
outstanding work that remains after a timeout. Its CPU provider reports
process-visible parallelism and binary target architecture, not host-wide CPU
facts. See the [hardware provider conformance reference](hardware-provider-conformance.md)
for identity, freshness, privacy, and fixture requirements. These contracts do
not claim that non-CPU hardware providers or cross-platform metrics are
implemented.

`workspace-check policy` checks direct dependency direction, shared declarations
in normal, development, build and target-conditional dependency tables,
lint inheritance, crates.io-only external sources, reviewed license expressions
and native-link metadata. The lockfile supplies registry checksums. The policy
accepts permissive licenses, including the Unicode data license, and selects a
permissive branch of reviewed OR expressions. Project code remains
AGPL-3.0-or-later. Bundled SQLite is public-domain upstream C code reached through
the MIT-licensed SQLite bindings. Third-party code uses its own safety policy.
This check is not a vulnerability audit, legal opinion or build-script sandbox.
Distributions still need complete notices and corresponding-source review.

SQLite is compiled into the daemon through `rusqlite`'s `bundled` feature.
There is no system SQLite or OpenSSL library requirement. Tokio supplies
scheduling and signals; Hyper and Axum supply HTTP; Serde supplies wire encoding.
The CLI's Reqwest defaults are disabled. Production remote management is not
enabled. The TLS boundary test supplies a disposable trusted proxy and test
identities to the daemon composition. Python ML environments remain separate and
optional; neither executable starts or discovers one.

## Native CI and target gaps

The Rust matrix is additive in `.github/workflows/checks.yml`. Each row runs
formatting, Clippy, tests, policy, an explicit-target release build, native smoke
and runtime-import inspection. Windows uses the native MSVC toolchain and linker.
A Windows compile error fails that row; there is no allowed-failure setting.
The unsafe regression fails if inherited policy permits the unchecked boundary.
Fail-fast is disabled so one failed platform does not hide evidence from others.

| Target                     | Native CI runner        | Evidence limit                                                        |
| -------------------------- | ----------------------- | --------------------------------------------------------------------- |
| `x86_64-unknown-linux-gnu` | Ubuntu 24.04            | Build and synthetic loopback smoke                                    |
| `x86_64-pc-windows-msvc`   | Windows Server 2022     | Build and synthetic loopback smoke; not clean Windows 11 installation |
| `aarch64-apple-darwin`     | macOS 15, Apple Silicon | Build and synthetic loopback smoke; not desktop packaging             |

These runner OS versions are the initial validation baselines, not a proven
minimum OS support contract. Linux binaries use the runner's glibc and system
loader. Windows binaries use the MSVC/Windows runtime available on the runner.
macOS binaries use the runner's SDK and system libraries. Inspect imports on
each native row; the `inspect` command fails on missing dependencies, Python
imports or unremapped build paths and reports library names without recording
local paths. This bounded inspection is not an exhaustive binary privacy audit.

No architecture-only cross-build job substitutes for native execution. Linux
ARM64, Linux musl, Windows ARM64, Intel macOS, older OS versions, OCI/NAS and
installed distributions remain unverified by this matrix. Add build-only targets
with that explicit label and obtain native execution evidence separately.
This bootstrap provides no inference, GPU, model-fit, migration, TLS or service
installation acceptance.

## Size, startup and idle measurement

The smoke reports the release executable file lengths in bytes. It measures
wall-clock time from daemon spawn through a successful HTTP CLI exit, including
CLI startup and up to 10 ms of polling granularity. This is not process-spawn-only
latency or inference latency. It then waits one second without application
requests and samples current daemon residency:

- Linux: `VmRSS` in `/proc/PID/status`, reported by the kernel in kB.
- macOS: `ps -o rss= -p PID`, in KiB.
- Windows: `Get-Process` `WorkingSet64`, in bytes.

These measurements include shared resident pages and are not private-memory or
peak-memory measurements. Repeat at least five release smokes on the same target,
compiler and flags. Report median and range, binary sizes, commit SHA, target and
whether filesystem caches were warm. Do not compare debug sizes with release
sizes or treat a single hosted-runner measurement as a performance threshold.
The conformance/performance harness supplies broader comparisons separately.
