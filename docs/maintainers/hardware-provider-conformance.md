# Hardware provider conformance

Hardware providers report observations. They do not approve a launch or
estimate that a model will fit.

## Provider contract

- Use a stable provider identifier and a bounded caller deadline. Run probes
  away from async executor threads; keep a fixed bound on probes that continue
  after their callers time out.
- Associate every device with the node and provider that discovered it. Device
  ordinals are local labels, not globally unique identities.
- Do not expose serial numbers, PCI addresses, filesystem paths, or raw
  diagnostic output in a capability report.
- Keep each metric's evidence state. `absent`, `unsupported`, `unknown`, and
  `stale` are distinct; none means zero.
- Timestamp successful observations. Keep timestamps unchanged when returning
  cached values, and mark expired values stale instead of refreshing the claim.
- Treat failed or timed-out probes as missing evidence. They must not block
  status, cancellation, or request handling.
- Skip provider invocation when a queued job is already cancelled. Check
  cancellation before polling the provider future. Cancellation cannot
  interrupt synchronous provider work already in progress.
- Label portable CPU readings precisely: process-visible parallelism is not the
  host's logical CPU count, and binary target architecture is not necessarily
  the native host architecture.
- Report advertised engine mechanisms, successful execution, and heuristic fit
  as separate evidence. A provider observation alone proves none of the latter.

## Daemon cache

The Rust daemon refreshes portable CPU evidence in the background. Internal
management code can read the node's last successful snapshot without waiting
for a probe. Failed refreshes leave the snapshot intact; each field ages from
its own observation time using the provider's cache lifetime. The cache does
not add a management API endpoint or start native accelerator probes.

## Required fixtures

Every provider implementation must include synthetic tests for:

1. A CPU-only host and a host with no accelerator provider.
2. Two nodes whose provider-local device ordinals overlap.
3. Missing tools and unsupported metrics.
4. A stalled probe while an independent status/cancellation task progresses.
5. Cached data before expiry and stale data after expiry.
6. Unknown measurements remaining null rather than becoming zero.

Fixtures use synthetic identifiers, timestamps, and metric values. They do not
run on detected host devices or publish local system details.

The daemon also tests a probe that times out while queued: once the blocking
worker is released, the provider must not be invoked and a healthy probe must
still run.

## Platform support

List each supported host and metric independently. A compiled provider or
recognizable device name is not support evidence. Keep untested Metal, ROCm,
Vulkan, and other backends as extension points until native provider tests
establish the reported metrics.
