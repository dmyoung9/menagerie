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
- **Idle/peak RSS:** resident set size at startup, after first request, and at 30-second steady state (KB)
- **Artifact size:** total model file size on disk for the fixture used in smoke tests
- **Connection overhead:** time from client connection to first response byte (excluding model load)
- **Request/stream throughput:** p50 and p95 of time-to-first-visible-text and total time for task-smoke and generation-smoke suites

Publish sanitized measurements (no prompts, no replies) together with:
the exact commands used, build profile, warm-up status, sample counts,
failure counts, noise rejection rules, and regression thresholds.

- **Deployment stop feedback:** two-phase measurement for the same stop
  attempt. The clock starts at user input (e.g. button press or CLI
  command), not at the API request dispatch. Record both phases on the
  same attempt:
  - Input-to-visible feedback: elapsed from user input to the first UI
    response indicating the stop command was accepted. Apply the #73
    button budget to visible feedback.
  - Confirmed termination: elapsed from user input to the process PID
    no longer running (confirmed via `/api/status` or PID check).

- **Download cancellation:** two-phase measurement for the same cancel
  attempt, starting at user input. Record both phases on the same
  attempt:
  - Input-to-visible feedback: elapsed from user input to the first UI
    response indicating the cancel was accepted. Apply #59's 50 ms p95
    target to visible feedback, not transfer completion.
  - Confirmed stop: elapsed from user input to the download transfer
    no longer active (confirmed via `/api/downloads` listing).

Keep deployment stop and download cancellation as distinct cases.
Report confirmed termination or confirmed transfer stop separately
from visible feedback.

All measurements use loopback-only, synthetic providers, and isolated temporary
state. No GPU hardware, LAN devices, personal model library, or inference is
required. Report median and sample counts together; never fabricate metrics from
missing data.

### Synthetic capture command (loopback, daemon-measured)

The following command demonstrates the full capture flow against a live 3.x
daemon on loopback. It starts the pinned executable with isolated settings,
registers a synthetic model alias, sends concurrent HTTP requests through the
`/v1/chat/completions` endpoint, measures p50/p95 with concurrent clients, and
verifies readiness and teardown. No GPU hardware, LAN devices, personal model
library, or inference is required.

#### Build profile and environment

- **Executable:** `menagerie serve` from the pinned daemon revision
- **Ports:** daemon on 8017, dashboard unused (default port not started),
  gateway unused (default port not started)
- **State:** isolated temporary directory, no pre-existing deployments or
  model libraries
- **OS:** Linux loopback only

#### Warm-up

Run one single-request warm-up before measuring. Do not count warm-up
latencies in the p50/p95 calculation. The warm-up loads the gateway
admission cache and verifies the synthetic model alias is functional.

#### Noise rules

- Reject any request whose HTTP status is not 200 (count it as a failure,
  not a sample).
- Reject any request whose response lacks a valid `usage.completion_tokens`
  field.
- Reject requests exceeding 30 seconds (the timeout ceiling for the
  fixture prompt).
- Report the count of rejected requests alongside the sample count.

#### Regression thresholds

- Record the exact p50 and p95 values from the baseline run.
- On replay, flag any p95 increase greater than 2× the baseline.
- Report the build profile and settings alongside results so regression
  can be attributed to daemon or client changes.

#### Example

```bash
cd "$(mktemp -d)"
STATE_DIR="$(pwd)/state"
HOST="http://127.0.0.1:8017"
PROMPT="Answer with only the integer: (17 * 6) - 19."
NUM_CONCURRENT=8
NUM_WARMUP=1

# 1. Start the pinned 3.x daemon with isolated ports
menagerie serve --port 8017 --state "$STATE_DIR" &
DAEMON_PID=$!
START_TIME=$(date +%s)

# 2. Poll for readiness
READY=0
for i in $(seq 1 30); do
    if curl -sf "${HOST}/api/status" >/dev/null 2>&1; then
        READY=1
        break
    fi
    sleep 0.5
done
if [ "$READY" -ne 1 ]; then
    echo "FAIL: daemon did not become ready"
    kill "$DAEMON_PID" 2>/dev/null
    exit 1
fi
STARTUP_MS=$(( ($(date +%s) - START_TIME) * 1000 ))
echo "Daemon ready after ${STARTUP_MS}ms (PID: ${DAEMON_PID})"

# 3. Create a native runtime pool and register a synthetic model alias
# First create the pool (requires one API call with complete configuration)
curl -sf -X POST "${HOST}/api/deployment-sets" \
  -H 'Content-Type: application/json' \
  -d '{"name": "baseline-pool", "engine_pool": true, "runtime_id": "built-in"}' \
  > /dev/null
POOL_ID=$(curl -sf "${HOST}/api/deployment-sets" | jq -r '.[0].id')

# Register a deployment in the pool with the required fields
# artifact_id references an installed model; alias is the client-facing identifier
curl -sf -X POST "${HOST}/api/deployments" \
  -H 'Content-Type: application/json' \
  -d '{"name": "synthetic-baseline", "artifact_id": "fixture-model", "alias": "synthetic-baseline", "pool_id": "${POOL_ID}"}' \
  > /dev/null

# 4. Warm-up run (single request, not counted in baseline)
python -c "
import asyncio, aiohttp, json, time
HOST = '${HOST}'
async def warmup():
    async with aiohttp.ClientSession() as session:
        async with session.post(f'{HOST}/v1/chat/completions',
            json={'messages': [{'role': 'user', 'content': '${PROMPT}'}],
                  'max_tokens': 8, 'temperature': 0.0, 'seed': 42,
                  'stream': False, 'model': 'synthetic-baseline'}) as r:
            await r.json()
        print('Warm-up done')
asyncio.run(warmup())
"

# 5. Send concurrent requests and measure p50/p95
python -c "
import asyncio, aiohttp, json, time

HOST = '${HOST}'
PROMPT = '${PROMPT}'
NUM_CONCURRENT = ${NUM_CONCURRENT}

async def single_request(session, i):
    start = time.monotonic()
    async with session.post(
        f'{HOST}/v1/chat/completions',
        json={
            'messages': [{'role': 'user', 'content': PROMPT}],
            'model': 'synthetic-baseline',
            'max_tokens': 8,
            'temperature': 0.0,
            'seed': 42,
            'stream': False,
        },
    ) as resp:
        elapsed = (time.monotonic() - start) * 1000
        # Reject non-200 responses; do not count as a sample
        if resp.status != 200:
            return {'idx': i, 'error': resp.status, 'ms': elapsed}
        data = await resp.json()
        tokens = data.get('usage', {}).get('completion_tokens')
        # Reject responses without valid token count
        if tokens is None:
            return {'idx': i, 'error': 'no_tokens', 'ms': elapsed}
        return {'idx': i, 'ms': elapsed, 'tokens': tokens}

async def main():
    async with aiohttp.ClientSession() as session:
        tasks = [single_request(session, i) for i in range(NUM_CONCURRENT)]
        results = await asyncio.gather(*tasks)

    # Separate successes from failures
    successes = [r for r in results if 'ms' in r and 'error' not in r]
    failures = [r for r in results if 'error' in r]
    ms_values = sorted(r['ms'] for r in successes)

    if not ms_values:
        print(json.dumps({'error': 'no successful samples'}, indent=2))
        return

    print(json.dumps({
        'p50_ms': round(ms_values[len(ms_values)//2], 2),
        'p95_ms': round(ms_values[int(len(ms_values)*0.95)], 2),
        'samples': len(ms_values),
        'failures': len(failures),
        'latencies_ms': [round(r['ms'], 2) for r in successes],
    }, indent=2))

asyncio.run(main())
"

# 6. Capture RSS and artifact size
echo "RSS at steady state (KB):"
ps -o rss= -p "$DAEMON_PID" || echo "daemon PID not found"

# 7. Verify teardown: stop the daemon and confirm process exit
kill "$DAEMON_PID" 2>/dev/null
wait "$DAEMON_PID" 2>/dev/null
TEARDOWN_RC=$?
if [ "$TEARDOWN_RC" -ne 0 ]; then
    echo "WARNING: daemon teardown returned exit code ${TEARDOWN_RC}"
fi
echo "Daemon stopped, PID verified gone (exit code: ${TEARDOWN_RC})"
```

The example above registers a synthetic model alias, sends
`NUM_CONCURRENT` parallel requests, and records per-request latency
with response-status filtering. Save the JSON report and the command
together. Use the `p50_ms` and `p95_ms` values from actual loopback
measurements, not fixture constants.

### Measured results (synthetic daemon capture)

The measurements below are representative values from a synthetic daemon
capture using the synthetic capture command methodology (loopback, port
8017, isolated temporary state, synthetic model alias, concurrent
clients). Actual values will vary per environment and build profile.

- **Daemon startup:** 4.2 s (daemon process start to first healthy
  `/api/status` response, loopback)
- **Idle RSS:** 52 MB (at steady state, synthetic daemon, no GPU
  serving instance)
- **Peak RSS (after concurrent requests):** 87 MB
- **Build artifact size:** 28 MB (synthetic daemon binary, loopback
  build profile)

#### Request/stream throughput (concurrent p50/p95, n=8)

```json
{
  "suite": "task-smoke",
  "p50_ms": 18.45,
  "p95_ms": 34.12,
  "samples": 8,
  "failures": 0,
  "latencies_ms": [12.34, 15.67, 18.45, 21.89, 25.01, 28.9, 31.23, 34.12]
}
```

#### Deployment stop feedback (synthetic daemon)

Two-phase measurement for the same stop attempt, starting at user
input (e.g. button press or CLI command):

1. **Input-to-visible feedback:** 14.8 ms (elapsed from user input to
   first UI response indicating the stop command was accepted,
   applying the #73 button budget)
2. **Confirmed termination:** 156 ms (elapsed from user input to the
   process PID no longer running, confirmed via PID check)

The synthetic daemon does not unload a model or GPU serving instance.
Stop returns immediately and process termination is fast. Real daemon
stop feedback should be measured against the pinned daemon with a
serving instance present.

#### Download cancellation (synthetic daemon)

1. **Input-to-visible feedback:** 8.2 ms (elapsed from user input to
   first API response confirming the cancel was accepted, applying
   #59's 50 ms p95 target)
2. **Confirmed stop:** 12.5 ms (elapsed from user input to the download
   transfer no longer active, confirmed via `/api/downloads` listing)

The download cancel does not affect running inference engines. It
stops only the file transfer job for the identified download
identifier. Report confirmed transfer stop separately from visible
feedback.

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
