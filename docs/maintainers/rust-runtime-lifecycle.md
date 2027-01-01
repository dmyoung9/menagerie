# Rust node runtime lifecycle

The Rust daemon library has a bounded allocation owner in `lifecycle.rs`. It
holds a pool key from the first admitted start until the supervisor confirms
cleanup. Readiness and request leases are scoped to that allocation, not just
the pool name. A stale health update cannot mark a replacement ready. Request
leases live with upstream work, including when the downstream client is gone.
No allocation lock is held across an engine call or stream.

If a reviewed start expires while waiting for dispatch, the management service
releases its dispatch slot rather than invoking the effect. The job is not
reported cancelled until the owner confirms cleanup or absence.

The owner can claim one reviewed idle resident per measured-pressure decision.
A busy, protected, unreviewed or wrong-device resident is not a candidate for
device-memory reclaim. Time-based idle unload is independent of measured memory
pressure; it can be left unset when the adapter manages idle residency. Estimates
are not inputs to either decision. The caller must supply fresh measurements
and re-read them before considering another pressure-driven reclaim.

On Linux the daemon constructs one runtime supervisor after taking the registry
lock and before publishing readiness. Launch takes a node-resolved command,
retains a reference to the exact installed build, and rechecks its reviewed
manifest through the same evidence provider as engine inventory. Spawning
does not equal readiness; the deployment adapter must supply a health
observation for that allocation. Execution evidence is recorded separately
from health and must come from an exercised mechanism.

A watchdog owns each same-group process tree. The daemon persists launch
intent before handing the executable to the watchdog. On daemon death the
watchdog observes pipe closure, terminates its group, reaps the root and
records cleanup. Restart checks the local journal before accepting new work:
it waits for that cleanup, clears records from a previous OS boot, and
refuses readiness if an armed launch cannot be reconciled. After watchdog
death in the same boot and PID namespace it can confirm that an acknowledged
group is absent, but it never signals a saved group or treats a responding
port as proof of identity. An unacknowledged spawn or occupied group number
can require operator investigation; do not delete its record merely to make
readiness pass. The Linux group does not contain a descendant that leaves
the group and is not a sandbox.

Run `cargo test --locked -p menagerie-daemon lifecycle --lib` for the policy
tests and, on Linux, `cargo test --locked -p menagerie-daemon --test lifecycle_process --test runtime_supervisor`
for the native fake-child tests. The latter checks ordinary daemon readiness
after process loss, build replacement, contending launches and stops, and
reclaim while another fake process continues producing output with its lease
held. Production deployment/apply and gateway dispatch still need to supply
the reviewed node-local plan and request lifetime; these tests do not show
enrolled delegation, real inference, or native Windows/macOS supervision.
