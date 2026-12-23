# Testing and isolation

This page is for contributors. Ordinary checks use synthetic data, temporary
state, fake runtimes, and mocked upstream APIs. They must work without personal
credentials, a model library, an installed client, GPU hardware, or LAN devices.
Dependency installation and builds can require network access; test execution
must not silently use external services.

## Ordinary suites

- `tests/test_*.py`: backend behavior, API contracts, lifecycle with fake runtimes,
  and packaging. The shared fixture isolates HOME/XDG/cache state and permits only
  loopback sockets. Hardware collection is replaced with synthetic telemetry.
- `frontend/tests/*.test.ts`: frontend logic with explicit inputs/mocked transport.
- `frontend/tests/browser/`: a fresh browser context and dedicated Vite server;
  mocked API responses and a network allowlist. Unexpected API requests fail.
- `plugins/opencode/discovery.test.ts`: in-memory SDK/transport behavior.
- Native Windows CI runs host locking, Unicode argv, Job Object tree ownership,
  probe timeout/crash cleanup, launcher identity/recovery, and Windows engine ZIP
  tests. These use synthetic telemetry/fixtures and no inference.
- The Windows installed-installer check runs in an isolated disposable runner
  account, uses a frozen fake worker, removes developer tools from child `PATH`,
  and verifies launch, duplicate starts, occupied ports, dashboard assets, fake
  inference/streaming, clean tree shutdown, upgrade and retained state. It is not
  a clean Windows 11 or GPU acceptance claim.
- Optional uninstaller cleanup is tested with synthetic data only: independent
  categories/all, explicit confirmation, default retention, interactive Cancel,
  external-file retention, busy-state refusal and directory-link/junction guards.
  Never exercise those options against a daily-driver installation for a test.

### Browser fixture modes

From `frontend/`, `npm run test:ui` builds the dashboard and the effects harness
once in a private temporary directory, then serves them on loopback. React
development diagnostics stay enabled. The fixture build does not use or replace
`dist/`. Restart the run to pick up edits.

For a small selection or interactive editing, skip the up-front bundle:

```sh
MENAGERIE_TEST_DEV=1 npm run test:ui -- catalog-search
```

If another checkout is using port 8049, set `MENAGERIE_TEST_PORT` to an unused
port from 1024 to 65535. Both modes refuse to reuse an existing server and
keep browser contexts, API fixtures and network isolation per test.

### Test output and isolation

Run commands from [development](development.md). Screenshots/traces from the
maintained browser suite contain fixtures only and stay under ignored
`frontend/test-results/`. They must never be produced from a personal browser
profile. Legacy fixture runners in `smoke_*.js` use the documented fixture-server
port in each file; run them only in a fresh browser context. They do not save
screenshots. Captures belong only to the maintained fixture suite.
Catalog and dashboard smoke coverage lives in the maintained browser suite;
there is no automatic live-dashboard screenshot runner.

### Optional fast registry checks on Linux

Run `uv run --no-sync python -m scripts.test_fast` to exercise aliases, templates,
resource previews, configuration constraints and model setup. The helper puts
pytest's temporary registries in a fresh private directory on `/dev/shm` and
removes it on exit. This uses shared memory and works on `noexec` mounts because
the process-launch case is excluded. Each test still gets its own SQLite files.

Run the ordinary disk-backed suite before merging. The shortcut omits process
launch, storage pressure and recovery coverage and is not a disk benchmark.

## Opt-in integration checks

These are not ordinary test-suite prerequisites and are never run implicitly:

| Command                                                                            | Side effects and requirements                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `python -m scripts.check_opencode`                                                 | Installed OpenCode V2; temporary config and fake loopback catalog; no inference. SDK dependency resolution may need internet.                                                                                                         |
| `bash scripts/check_linux_install.sh PRIOR_INSTALL_SH CANDIDATE_BUNDLE`            | Checks fresh install, upgrade and rollback in a disposable Docker container. Requires distinct versions, internet access and the candidate bundle’s adjacent `SHA256SUMS`. Does not install on the host or use the GPU.                             |
| `python -m scripts.check_container IMAGE`                                          | Explicit locally built Docker image; disposable network/volume and synthetic state; verifies non-root operation, restart/replacement, shutdown and network boundaries. No GPU or inference. Also runs in CI.                          |
| `python -m scripts.check_windows --installer PATH --worker PATH [--baseline PATH]` | Native Windows disposable account; local installer and frozen fake worker. Creates/removes installation entries and shortcuts; temporary state/model fixtures. No runtime/model downloads or real inference. Also runs in Windows CI. |
| `python -m scripts.smoke_opencode --approve`                                       | Downloads a CPU engine and small model; performs real inference with temporary application/client state.                                                                                                                              |
| `python -m scripts.smoke_vllm --approve`                                           | Downloads a GPU runtime/model and uses GPU capacity with temporary state.                                                                                                                                                             |
| `python tests/live_acceptance.py --gateway-port PORT --alias ALIAS --approve`      | Targets an existing gateway. Requests may load models and evict eligible deployments under saved policy. Does not edit configuration.                                                                                                 |

For Linux installer portability, pass `--image IMAGE` to select an APT, DNF,
or pacman base image; the default remains Debian 12 slim. Pass
`--baseline-bundle PATH` with the prior release's adjacent `SHA256SUMS` to
use a verified local baseline instead of redownloading it. Use only a trusted
installer, bundle and base image. Record the image digest and versions along
with the result. A container pass verifies userspace packaging and state
retention with synthetic data. It does not verify the host's service manager,
desktop integration, GPU drivers, model downloads, or real inference.

Run Python integration checks with the intended environment's interpreter. Review
resource and network costs before approving live checks. They summarize outcomes;
raw runtime logs, complete client events, host telemetry, and credentials must not
be printed as routine test results. Temporary directories are not a security
sandbox: live runtimes still execute trusted code under the invoking account.

## Multi-model acceptance

Model swapping alone does not verify concurrent residency. When GPU testing
is explicitly authorized, use two deployments sized to fit together without
changing saved configurations. Cover two independently loaded workers in the
same native router and separate runtimes. Confirm actual native residency and
distinct worker identity before overlapping requests.

Check that the gateway preserves model IDs and returns both responses; each
detail view and its throughput stay scoped to that model; and Overview counts
both requests while clearly naming the model for any single rate or memory
breakdown. A resident model can report no placement data, and a ready router
is not evidence that any of its models are resident. Never substitute shared
process totals for per-model allocations. Re-test lifecycle controls and
pressure recovery separately rather than claiming them from a request smoke.

## New tests and publication

Keep fixtures demonstrably synthetic. A private-address literal used by an ASGI
transport is not a connection to a real device; do not replace it with a discovered
address. Preserve meaningful behavioral assertions when removing environment
coupling. Use explicit local artifact inputs rather than an authenticated release
download. Add regression checks for isolation and safe output when changing helpers.

Inspect wheel and source archives before distributing them. Ignored
files and CI artifacts are not automatically safe to publish. See the
[release checklist](release-validation.md) for acceptance and publication boundaries.

## Platform verification status

The process-tree isolation tests in `tests/test_host.py` exercise the following
on the current platform:

- **POSIX (Linux)**: process-group termination via ``os.killpg()`` targets the
  worker's process group; unrelated processes in the same session survive
  ``terminate()``. Verified by ``test_unrelated_process_survives_termination``
  and the existing ``test_owned_tree_cleanup_and_stale_identity`` fixture.
- **Windows**: ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` terminates only processes
  assigned to the daemon's Job Object. Verified by
  ``test_daemon_crash_closes_worker_job`` (CI-only) and
  ``test_daemon_restart_recovery``.

### Known gaps

- **Windows non-admin account isolation**: The native test suite runs under the
  CI account, which has sufficient privileges to create Job Objects. Explicit
  non-admin account testing is deferred to a live OS-level run on a constrained
  user profile.
- **Cross-compiled builds**: Emulated or cross-compiled test artifacts exercise
  process-group logic on the host but do not validate the actual binary
  deployment path for the target platform.
- **Non-admin account environment isolation**: ``test_check_isolation.py``
  already verifies no leaked credentials, no personal config, and no external
  network exposure. Process-level isolation on a non-admin account requires the
  separate live OS-level run documented above.
