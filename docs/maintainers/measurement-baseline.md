# Measurement baseline for 3.x → Rust comparison

This reference documents the pinned 3.x baseline, the measurement methodology,
and the procedures for replaying results against the first Rust node. It
supplements the frozen compatibility baseline and the Rust conformance harness.

## Pinned revision and fixtures

The 3.x baseline uses the exact commit from the compatibility baseline. Use the
commit hash, never a tip-of-branch reference:

| Reference | Immutable commit | Purpose |
| --- | --- | --- |
| Released `v3.5.0` (peeled tag) | `40aa911a3d22673a402b807c6ae3a60d5444c19e` | Released surface inventory |
| `develop` comparison (frozen) | `34ee0a2953e49abbdb9aca55608f047bae1db765` | Executable reference and later 3.x additions |

Both report version 3.5.0. The commit identifies the inputs, not the version
string. Fixture data in `tests/fixtures/compatibility/` is taken from the
`develop` comparison commit. The `surfaces.json` inventory contains the complete
surface declaration matrix. `catalog.json` and `layout4.json` provide the
device and layout fixtures used by the comparison replay.

## Measurement methodology

Use the existing benchmark harness in `controlplane/benchmarks.py` and
`tests/test_benchmarks.py`. The harness measures time-to-first-visible-text,
wall time, output token count, and native decode throughput (when reported)
across two alternating deployments in serial order. It is not a quality
benchmark for generated content; quality scoring applies only to the task-smoke
suite against fixed expected answers.

### 3.x baseline capture

Run the baseline against the 3.x daemon on the pinned revision. Record:

- **Startup time:** elapsed from daemon process start to first healthy `/api/status` response
- **Idle/peak RSS:** resident set size at startup, after first request, and at 30-second steady state
- **Artifact size:** total model file size on disk for the fixture used in smoke tests
- **Connection overhead:** time from client connection to first response byte (excluding model load)
- **Request/stream throughput:** p50 and p95 of time-to-first-visible-text and total time for task-smoke and generation-smoke suites
- **Stop feedback:** time from `POST /api/deployments/{id}/stop` to process termination
- **Cancellation:** separate measurement for `POST /api/downloads/{id}/stop` against an active download

All measurements use loopback-only, synthetic providers, and isolated temporary
state. No GPU hardware, LAN devices, personal model library, or inference is
required. Report median and sample counts together; never fabricate metrics from
missing data.

### Replay on the Rust node

When the first end-to-end Rust node (see #226) is runnable, replay the same
suites against the Rust daemon using identical request settings, prompts, and
timing methodology. The Rust node's native decode throughput (if reported) and
time-to-first-visible-text are the primary comparison points. Report supported
and unsupported cases explicitly; do not label missing behavior as passing. Link
the tested revisions, the comparison table, and the first bottleneck to #186 and
#226.

## Browser comparison

Run fresh-context Playwright tests against the Rust daemon when the dashboard
path exists. Use `frontend/tests/browser/` fixtures only. Mock API responses
and a dedicated Vite server; unexpected requests should fail. Run the fixture-
only Playwright suite separately from the browser comparison. Report remaining
coverage against #220, which owns full standalone parity.

## Limitations and noise

- End-to-end timings include model load, gateway overhead, and scheduling. Do
  not claim raw throughput from wall-to-wall time without isolating the model
  from the router.
- Tokenizers differ between implementations. Do not normalize token counts.
- Report warm-up status only when residency is verified before and throughout
  the run. Never copy shared router RSS or VRAM into per-model columns.
- The benchmark harness shares gateway in-memory admission accounting without
  writing to request history. An arriving gateway request aborts the comparison.
- Native worker residency can change independently during the run. Report
  this as a known variance, not as a passing result.

## Linkage

| Document | Issue |
| --- | --- |
| Compatibility baseline (3.x surface inventory) | #188 |
| Rust conformance harness | #190 |
| Rust workspace bootstrap | #189 |
| Node ownership contract | #187 |
| First end-to-end Rust node | #226 |
| Full standalone parity | #220 |
| Gateway implementation | #202 |
| Management contract | #191 |
