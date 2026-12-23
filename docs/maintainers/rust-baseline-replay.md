# First Rust node: idle baseline replay

This replay narrows the [3.x measurement baseline] to the first Rust node's
supported measurement boundaries. It uses no models, providers, live daemon,
or saved state. The separate [Rust node demonstration](rust-node-demo.md)
checks active synthetic streaming and disconnect propagation; those are not
equivalent to completing a 3.x chat request or clicking Stop.

## Pins and commands

- 3.x daemon: `34ee0a2953e49abbdb9aca55608f047bae1db765`, the same executable
  source, lockfiles and checkout launcher as the original 3.5.0 capture.
  The [3.x measurement baseline] is pinned at
  `deeea1d2709ac5b19ebdaccdea1a42519f31a5cb`. Its synthetic provider and
  browser fixtures are not needed for this idle case.
- Rust daemon and synthetic engine: `eb307d388297702a8b3e433789aa2dc1ed013426`,
  the merged [#247] checkpoint. Build the remapped, stripped release binary
  with the locked graph. Idle trials don't start the engine or a coordinator.
- Native Linux x86-64, Python 3.13.14, Node 26.7.0, Rust 1.95.0, GCC 13.3.0.
  Dependency installation and building run outside the capture namespace.

From the checkout containing this guide, with `uv`, `npm`, the pinned Rust
toolchain, `unshare`, `ip` and Bubblewrap (`bwrap`) available:

```sh
set -eu
guide=$(git rev-parse --show-toplevel)
capture=$(mktemp -d)
git worktree add --detach "$capture/3x" 34ee0a2953e49abbdb9aca55608f047bae1db765
git worktree add --detach "$capture/rust" eb307d388297702a8b3e433789aa2dc1ed013426
(
  cd "$capture/3x"
  uv sync --python 3.13 --locked --no-install-project
  uv build --wheel --python 3.13
)
(
  cd "$capture/rust"
  cargo run --locked -p workspace-check -- build x86_64-unknown-linux-gnu
)
release="$capture/rust/target/x86_64-unknown-linux-gnu/release"
stat -c %s "$capture/3x/dist/menagerie-3.5.0-py3-none-any.whl" "$release/menagerie-daemon"
unshare --user --map-root-user --net sh -ec 'ip link set lo up; exec "$@"' sh \
  bwrap --ro-bind / / --bind "$capture" "$capture" \
    --dev /dev --tmpfs /sys --unshare-pid --proc /proc --die-with-parent \
    --setenv TMPDIR "$capture" --chdir "$guide" -- sh -ec '
      "$1/.venv/bin/python" -m scripts.replay_idle_baseline "$1" "$2/menagerie-daemon"
      "$1/.venv/bin/python" "$3/scripts/rust_node_demo.py" "$2" --repeat 5
    ' sh "$capture/3x" "$release" "$capture/rust"
git worktree remove "$capture/3x"
git worktree remove "$capture/rust"
rmdir "$capture"
```

If a command fails, inspect only your own capture directory before removing
the detached worktrees. Don't run without network and device isolation.

Both sides run under the same Bubblewrap setup as the 3.x reference: minimal
`/dev`, empty `/sys`, and a private PID namespace. The 3.x daemon still runs
its normal startup telemetry; the sandbox prevents it from collecting host
GPU readings. The cost of any failed telemetry probe remains in the 3.x timing.

## Comparison protocol

Five fresh trials per implementation, sequential and alternating which
implementation runs first. Both start with fresh local state and empty serving
workloads. No process warm-up or filesystem cache flush. Probe every 20 ms
after unsuccessful attempts, with a 20-second startup deadline. Verify both
listeners belong to the launched process. 3.x checks version, instance,
process creation time and state via `/api/status`, plus an empty `/v1/models`
result. Rust checks the synthetic node's status over HTTP and requires the
engine-unloaded `503` from the separate stream listener. These are equivalent
**idle service boundaries**, not identical endpoint or feature sets.

Sample daemon-only RSS immediately at verified readiness and every 10 ms
through the idle connection workload. No RSS samples are taken before
readiness; a short workload may finish before a second sample. This peak
excludes the loaded provider and is not an OS high-water mark. After one
ignored warm-up per port, measure 20 fresh TCP connects per port per trial
from immediately before `connect` until return, excluding socket allocation,
HTTP and close. No concurrency,
connection reuse or DNS. Require clean exit, closed listeners and (3.x) removed
instance metadata. Fail the whole replay on an invalid sample or failed
teardown. No trimming or retrying to remove slow samples; p50 is median and
p95 is nearest rank. With five process samples the p95 is the maximum.

Flag a Rust p95 greater than 2× the same-run 3.x p95 for investigation only,
not as a CI gate. For sub-millisecond TCP results, report the absolute
difference and treat ratios within 0.01 ms of the baseline as timing noise.
Do not apply the threshold to unlike artifacts, HTTP completion or cancellation.

## Measured results

| Idle boundary | n per build | 3.x p50 / p95 | Rust p50 / p95 |
| --- | ---: | ---: | ---: |
| Spawn to verified readiness (ms) | 5 | 350.959 / 354.807 | 102.343 / 102.801 |
| Daemon RSS at readiness (bytes) | 5 | 73,203,712 / 73,347,072 | 6,340,608 / 6,352,896 |
| Sampled peak idle RSS (bytes) | 5 | 73,203,712 / 73,347,072 | 6,340,608 / 6,352,896 |
| Fresh management TCP connect (ms) | 100 | 0.005 / 0.006 | 0.005 / 0.007 |
| Fresh serving TCP connect (ms) | 100 | 0.004 / 0.006 | 0.005 / 0.006 |

The narrower Rust demo used less idle memory and reached its readiness boundary
sooner. The sampled idle peak had the same p50 and p95 as readiness RSS. The TCP p95
differences were at most 0.001 ms, below the noise allowance. No
matched p95 crossed the investigation rule. Fresh startup was the largest
measured Rust delay and the first place to instrument if it regresses. This
capture doesn't separate process startup, SQLite initialization and probe
scheduling; the 20 ms retry interval is material to the Rust number.

The compressed 3.x wheel was **3,303,336 bytes**. The uncompressed Rust daemon
executable was **4,455,800 bytes**. The wheel includes the dashboard and plugin
and needs its Python dependencies; the daemon isn't a Rust distribution and
excludes the CLI and dashboard. These sizes aren't a packaging regression or a
comparison of installed footprints.

Five separate runs of the two-node demo confirmed upstream cancellation after
client transport shutdown (median **0.125 ms**, range **0.122–0.212 ms**).
The harness required the gateway and engine to go idle and the upstream to
report `client_disconnect`. This uses an active synthetic engine, unlike the
idle replay. It doesn't measure browser feedback or deployment unload.

## Not comparable on this checkpoint

| 3.x boundary | Rust checkpoint limitation |
| --- | --- |
| JSON request headers and body completion | No `/v1/chat/completions` route for the pinned payload. |
| SSE headers, first content, final event and EOF | The demo's `/stream` path uses a different payload and deliberately disconnects. No matched full SSE completion or direct-provider control. |
| Concurrent JSON/SSE p50 and p95 | No matched four-client completion workload. |
| Loaded peak RSS, gateway overhead and engine throughput | Idle RSS excludes loaded work; bare TCP has no gateway or engine time. Neither run measures real engine throughput. |
| Deploy/Download Stop feedback and actual cancellation | A client disconnect is not a Stop click, deployment unload, job cancellation or download sender disconnect. The [#59] and [#73] UI budgets don't apply to demo transport timing. |
| Fresh browser context against a real Rust daemon | Waits for the dashboard path in [#211]. Fixture-only Playwright is separate and does not count. Full standalone parity stays with [#220]. |

The release evidence is tracked on [#186]; the runnable checkpoint is [#226]
and the remaining comparison is [#243].

[#59]: https://github.com/dmyoung9/menagerie/issues/59
[#73]: https://github.com/dmyoung9/menagerie/issues/73
[#186]: https://github.com/dmyoung9/menagerie/issues/186
[#211]: https://github.com/dmyoung9/menagerie/issues/211
[#220]: https://github.com/dmyoung9/menagerie/issues/220
[#226]: https://github.com/dmyoung9/menagerie/issues/226
[#243]: https://github.com/dmyoung9/menagerie/issues/243
[#247]: https://github.com/dmyoung9/menagerie/pull/247
[3.x measurement baseline]: https://github.com/dmyoung9/menagerie/blob/deeea1d2709ac5b19ebdaccdea1a42519f31a5cb/docs/maintainers/measurement-baseline.md
