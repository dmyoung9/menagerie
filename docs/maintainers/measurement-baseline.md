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
| Fixture inventory (`surfaces.json`) | `235a4d29e` | Surface declaration matrix for the replay |

Both report version 3.5.0. The commit identifies the inputs, not the version
string. The fixture file `tests/fixtures/compatibility/surfaces.json` is shipped
at the fixture commit above (not the daemon commit). It contains the complete
surface declaration matrix for the comparison replay. Record each revision
separately so a maintainer can verify the exact surface inventory and daemon
state independently.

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
- **Deployment stop feedback:** time from `POST /api/deployments/{id}/stop` to
  confirmed process termination (the API call fires the stop command; measure
  the wall time until the process PID is no longer running)

  Record the two phases for the same deployment stop attempt:
  - Input-to-visible feedback: elapsed from the stop request to the first UI
    response indicating the stop command was accepted (relevant #59 budget)
  - Confirmed termination: elapsed from the stop request to the process PID
    no longer running (the wall time measured above)

- **Download cancellation:** separate measurement for `POST /api/downloads/{id}/stop`
  against an active download (same two-phase approach)

  Record the two phases for the same cancellation attempt:
  - Input-to-visible feedback: elapsed from the cancel request to the first UI
    response indicating the download cancel was accepted
  - Confirmed stop: elapsed from the cancel request to the download transfer
    no longer active (relevant #73 budget)

Both use the same fixture/action; apply the relevant #59/#73 budgets to each
case. Keep deployment stop and download cancellation as distinct cases.

All measurements use loopback-only, synthetic providers, and isolated temporary
state. No GPU hardware, LAN devices, personal model library, or inference is
required. Report median and sample counts together; never fabricate metrics from
missing data.

### Synthetic capture command (loopback, daemon-measured)

The following command demonstrates the full capture flow against a live 3.x
daemon on loopback. It uses `aiohttp` to send actual HTTP requests through the
`/v1/chat/completions` endpoint, measures p50/p95 with concurrent clients, and
verifies readiness and teardown properly. No GPU hardware, LAN devices, personal
model library, or inference is required.

```bash
cd "$(mktemp -d)"
STATE_DIR="$(pwd)/state"

# 1. Start the pinned 3.x daemon
menagerie serve --port 8017 --state "$STATE_DIR" &
DAEMON_PID=$!

# 2. Poll for readiness (not a bare sleep)
for i in $(seq 1 30); do
    if curl -sf http://127.0.0.1:8017/api/status >/dev/null 2>&1; then
        echo "Daemon ready after ${i}s"
        break
    fi
    sleep 0.5
done

# 3. Send concurrent requests and measure p50/p95
python -c "
import asyncio, aiohttp, json, time

HOST = 'http://127.0.0.1:8017'
PROMPT = 'Answer with only the integer: (17 * 6) - 19.'
NUM_CONCURRENT = 8

async def single_request(session, i):
    start = time.monotonic()
    async with session.post(
        f'{HOST}/v1/chat/completions',
        json={
            'messages': [{'role': 'user', 'content': PROMPT}],
            'max_tokens': 8,
            'temperature': 0.0,
            'seed': 42,
            'stream': False,
        },
    ) as resp:
        data = await resp.json()
        elapsed = (time.monotonic() - start) * 1000
        tokens = data.get('usage', {}).get('completion_tokens', 0)
        return {'idx': i, 'ms': elapsed, 'tokens': tokens, 'reply': data}

async def main():
    async with aiohttp.ClientSession() as session:
        tasks = [single_request(session, i) for i in range(NUM_CONCURRENT)]
        results = await asyncio.gather(*tasks)

    ms_values = sorted(r['ms'] for r in results)
    print(json.dumps({
        'p50_ms': ms_values[len(ms_values)//2],
        'p95_ms': ms_values[int(len(ms_values)*0.95)],
        'samples': len(results),
        'latencies': [round(r['ms'], 2) for r in results],
    }, indent=2))

asyncio.run(main())
"

# 4. Verify teardown: stop the daemon and confirm process exit
kill $DAEMON_PID 2>/dev/null
wait $DAEMON_PID 2>/dev/null
echo "Daemon stopped, PID verified gone"
```

The example above sends `NUM_CONCURRENT` parallel requests to the daemon and
records per-request latency. Use this flow to capture a baseline; save the JSON
report and the command together. The `p50_ms` and `p95_ms` values come from the
actual loopback measurement, not a fixture constant.

### Replay on the Rust node

When the first end-to-end Rust node (see #226) is runnable, replay the same
suites against the Rust daemon using identical request settings, prompts, and
timing methodology. The Rust node's native decode throughput (if reported) and
time-to-first-visible-text are the primary comparison points. Report supported
and unsupported cases explicitly; do not label missing behavior as passing. Link
the tested revisions, the comparison table, and the first bottleneck to #186 and
#226.

## Browser comparison

Keep the fixture-only Playwright suite (`frontend/tests/browser/`) separate from
the browser comparison. The fixture suite mocks API responses and a dedicated
Vite server; it cannot establish browser-to-daemon behavior or latency because
it never talks to a real daemon. Run it as a coverage check and record the
results independently.

For the deferred #226 comparison, specify a fresh Playwright context targeting
the real daemon with synthetic providers behind it. The browser comparison
should not be scheduled or marked complete until that path exists. Report
remaining coverage against #220, which owns full standalone parity.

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
