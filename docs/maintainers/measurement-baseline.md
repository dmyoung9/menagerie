# Measurement baseline for 3.x → Rust comparison

This contributor reference measures a pinned 3.x daemon with synthetic providers.
It does not measure model quality, engine throughput, or hardware capacity.
Rust replay and real Rust dashboard comparison are pending on [#226].

## Pinned inputs

| Input | Revision | Purpose |
| --- | --- | --- |
| Released 3.5.0 | `40aa911a3d22673a402b807c6ae3a60d5444c19e` | Released surface inventory |
| 3.5.0 comparison daemon | `34ee0a2953e49abbdb9aca55608f047bae1db765` | Executable, default settings, and provider fixture source |
| [Compatibility surface inventory] | `235a4d29eb7e0d0c4c35cbabd781e6f8cb446a38` | Replay surface declarations, not timing inputs |
| [Capture harness](measurement-fixture/capture.py) and [browser driver](measurement-fixture/stop.cjs) | Same commit as this guide | Request workload, Stop actions, and instrumentation |

Record the guide and daemon commits separately. The capture uses the pinned
`tests/fake_runtime.py` with a deterministic completion envelope and a tiny
synthetic GGUF header. It registers the artifact, runtime, pool, and deployment
through the pinned daemon's API. The compatibility inventory is not read by
this capture.

## Reproduce the 3.x capture

Run from a checkout containing this guide. Use Linux x86-64 with unprivileged
user, network, and PID namespaces, `unshare`, `ip`, Bubblewrap (`bwrap`), `uv`,
Python 3.13, and Node 22+ with npm. The measured build used Python 3.13.14 and
Node 26.7.0. The browser step
requires Chromium from the pinned frontend's Playwright lockfile and its
system dependencies. Dependency and build setup can use the network. The captures
run with loopback as their only network interface; if namespace creation is
blocked, use a host that supports it rather than running without isolation.

Capture on a GPU-free host or hide the GPU devices and telemetry from the
daemon. `gpu-layers=0` configures the synthetic provider; it does not stop
the daemon from seeing a host GPU and applying its desktop headroom gate.
The Bubblewrap command below gives the capture a minimal `/dev`, an empty
`/sys`, and a private PID namespace so it cannot see host GPU device nodes
or query NVML through them. It leaves the daemon's safeguards unchanged.

```sh
set -eu
guide_root=$(git rev-parse --show-toplevel)
capture_root=$(mktemp -d)
pinned=34ee0a2953e49abbdb9aca55608f047bae1db765
git worktree add --detach "$capture_root/pinned" "$pinned"
cd "$capture_root/pinned"

uv sync --python 3.13 --locked --no-install-project
uv build --wheel --python 3.13
stat -c %s dist/menagerie-3.5.0-py3-none-any.whl
# If the locked Chromium is not already installed:
# (cd frontend && npx playwright install chromium)

capture() {
  unshare --user --map-root-user --net sh -ec '
    ip link set lo up
    exec bwrap --ro-bind / / --bind "$1" "$1" \
      --dev /dev --tmpfs /sys --unshare-pid --proc /proc --die-with-parent \
      --setenv TMPDIR "$1" -- .venv/bin/python "$2" "$3"
  ' sh "$capture_root" "$guide_root/docs/maintainers/measurement-fixture/capture.py" "$1"
}

failed_capture() {
  mode=$1
  expected=$2
  rc=0
  capture "$mode" > "$capture_root/$mode.json" 2> "$capture_root/$mode.stderr" || rc=$?
  test "$rc" -eq 1
  test ! -s "$capture_root/$mode.json"
  grep -F 'Teardown verified: daemon exited; no fixture descendants, listeners, or instance metadata.' \
    "$capture_root/$mode.stderr"
  grep -F "$expected" "$capture_root/$mode.stderr"
}

capture smoke
failed_capture invalid 'Artifact path does not exist'
failed_capture post-start-fail 'post-start daemon kill simulated'
failed_capture shutdown-timeout 'daemon stalled before graceful shutdown'
grep -Fx 'Graceful shutdown timed out; daemon killed.' "$capture_root/shutdown-timeout.stderr"
capture baseline > "$capture_root/baseline.json"
capture stop-smoke
capture stops > "$capture_root/stops.json"
```

`smoke` accepts one JSON completion for the fixture alias and one SSE
completion with three content deltas, a `stop` finish reason, and `[DONE]`
before EOF. `invalid` fails at local GGUF import. `post-start-fail` kills the
daemon after the provider starts. `shutdown-timeout` suspends the daemon
after the provider starts so `SIGTERM` cannot complete; only this control
shortens the graceful wait to one second. Require the timeout diagnostic
to distinguish that path from an immediate crash. Each control must exit 1,
leave stdout empty, and confirm teardown before reporting its expected failure.

Each trial creates fresh temporary HOME/XDG and daemon state and selects
unused dashboard, gateway, and provider loopback ports. Readiness checks the
version, instance ID, launch PID and creation time, and listener ownership.
The harness checks process exit, listener closure, and removal of the daemon's
instance metadata even on failure. On abnormal daemon exit it removes stale
instance metadata only from the trial's temporary state, after verifying
that the processes and listeners are gone. It reports a failed trial instead of a
partial benchmark if setup, validation, a timeout, or teardown fails. It does
not connect to a live daemon, model library, or model host.

## Measured 3.x results

The [published capture] used the checkout launcher `bin/menagerie` with the
pinned production dashboard and locked dependencies. The separately built
`menagerie-3.5.0-py3-none-any.whl` was **3,303,336 bytes** compressed. This is
wheel size, not installed footprint or model size. The launcher was not
measured from an installed wheel.

Five fresh daemon trials; p50 is median and p95 is nearest rank. Startup runs
from spawn to verified readiness, including the 20 ms probe cadence. Idle RSS
is daemon-only at readiness before registration; peak RSS is the highest
daemon RSS sampled at 10 ms intervals, not an OS high-water mark.

| Metric | n | p50 | p95 |
| --- | ---: | ---: | ---: |
| Startup (ms) | 5 | 414.351 | 901.097 |
| Idle RSS (bytes) | 5 | 72,871,936 | 73,166,848 |
| Sampled peak RSS (bytes) | 5 | 74,498,048 | 74,612,736 |

An on-demand synthetic llama.cpp pool used `gpu-layers=0` and the same alias
and prompt on both routes. Each route/mode had one validated warm-up per
trial, excluded from the results. Each trial then measured 20 sequential
requests per route and mode and five batches of four concurrent gateway
requests per mode. Every request opened a fresh TCP connection. The timer
starts before connect and measures cumulative time to TCP connection,
headers, first stream content, and complete JSON body or SSE EOF.

| Route and mode (100 requests per row) | TCP p50 / p95 (ms) | Headers p50 / p95 (ms) | First content p50 / p95 (ms) | Complete p50 / p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Direct JSON | 0.012 / 0.032 | 0.112 / 0.203 | — | 0.123 / 0.239 |
| Gateway JSON | 0.062 / 0.085 | 55.476 / 860.658 | — | 55.510 / 860.745 |
| Gateway JSON, concurrent | 0.166 / 0.288 | 183.355 / 3767.816 | — | 201.723 / 4743.999 |
| Direct SSE | 0.080 / 0.113 | 0.423 / 0.553 | 0.442 / 0.572 | 90.714 / 90.866 |
| Gateway SSE | 0.079 / 0.117 | 4.193 / 6.902 | 4.220 / 6.926 | 152.110 / 373.091 |
| Gateway SSE, concurrent | 0.193 / 0.355 | 12.212 / 127.061 | 12.345 / 127.248 | 293.878 / 935.619 |

The accepted run had zero invalid requests, a 30-second request ceiling, and
no outlier trimming. An earlier 3-second qualification run timed out and
produced no report. Fresh state does not mean a cold filesystem cache. Host
scheduling and storage can move the tails; retain the measured tail and
report failures from any replay. The direct provider is an end-to-end
control, including three 30 ms fixture delays in SSE. Its percentile
difference from the gateway is not isolated gateway overhead or engine time.
The serial Compare suite and its in-process tests are separate from these
measurements.

### Deployment and download Stop

The [published Stop run] used Chromium 156.0.8078.4 headless at 1280 × 900,
fresh browser contexts, and five trials with four attempts in each path per
trial. Both clocks start at the same trusted browser click. Feedback is the
first render opportunity with changed visible UI, with the following frame
recorded separately. Neither frame timestamp directly measures paint.
The host-clock alignment uncertainty was at most 1 ms in this run.

- **Deployment:** Confirm **Cancel requests and unload**. Read browser
  feedback from the dimmed/disabled control or dismissal of the dialog.
  A Linux PID file descriptor independently reports provider exit; the
  harness also verifies native listener closure.
- **Download:** Click **Cancel** while a loopback sender is actively
  transferring a 96 MiB fixture in 256 KiB writes paced at 20 ms. Read
  `Cancelling…` in the browser. Require `CANCELLED` from `/api/registry/jobs`
  and sender-observed peer disconnect before the transfer ends. Verify
  the byte count stays unchanged for another 250 ms. Confirmed cancellation
  is the later of observed job cancellation and sender disconnect, not the
  Stop API response. Byte counts at disconnect ranged from 6,815,744 to
  16,515,072 bytes.

| Observation | n | p50 / p95 (ms) |
| --- | ---: | ---: |
| Deployment first feedback opportunity | 20 | 54.900 / 58.300 |
| Deployment following frame | 20 | 71.050 / 75.700 |
| Deployment provider exit | 20 | 110.069 / 573.601 |
| Download first feedback opportunity | 20 | 15.850 / 16.300 |
| Download following frame | 20 | 32.100 / 32.300 |
| Download sender disconnect | 20 | 37.652 / 118.305 |
| Download `CANCELLED` observed | 20 | 71.629 / 163.694 |
| Download both cancellation conditions observed | 20 | 71.629 / 163.694 |

The [independent rerun] reproduced the smoke, invalid, and Stop checks,
including 20 clicks per Stop path. It did not repeat the request baseline or
wheel build. Download first feedback p95 was 16.5 ms (following frame
32.5 ms), within [#59]'s 50 ms p95 budget in both runs. Deployment first
feedback p95 was 48.3 ms (following frame 62.8 ms), versus 58.3 ms in
the published run. Deployment feedback straddled [#73]'s 50 ms p95 budget
and missed its 16 ms median ideal in both runs. It is variable near the budget,
not a demonstrated pass. The button budget does not apply to actual process
exit or transfer cancellation.

## Rust replay and browser scope

When [#226] has a runnable daemon and dashboard, pin that revision and
replay supported cases with matched build profile, settings, warm-ups,
concurrency, completion boundaries, and counts. Flag greater than 2× matched
p95 for investigation only: this threshold is provisional, not a CI gate.
Report unsupported cases explicitly and keep synthetic request timings
separate from engine throughput. Link the comparison and first bottleneck
from [#186] and [#226].

For the deferred browser comparison, use a fresh Playwright context against
the real Rust daemon with synthetic providers. The fixture-only Vite
Playwright suite mocks APIs and does not establish real-daemon behavior.
Track remaining standalone parity on [#220].

[#59]: https://github.com/dmyoung9/menagerie/issues/59
[#73]: https://github.com/dmyoung9/menagerie/issues/73
[#186]: https://github.com/dmyoung9/menagerie/issues/186
[#220]: https://github.com/dmyoung9/menagerie/issues/220
[#226]: https://github.com/dmyoung9/menagerie/issues/226
[Compatibility surface inventory]: https://github.com/dmyoung9/menagerie/blob/235a4d29eb7e0d0c4c35cbabd781e6f8cb446a38/tests/fixtures/compatibility/surfaces.json
[published capture]: https://github.com/dmyoung9/menagerie/pull/244#discussion_r5019949021
[published Stop run]: https://github.com/dmyoung9/menagerie/pull/244#discussion_r5019949905
[independent rerun]: https://github.com/dmyoung9/menagerie/pull/244#issuecomment-7957824862
