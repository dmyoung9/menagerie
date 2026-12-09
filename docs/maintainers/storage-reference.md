# State and retention reference

For backup and restore steps, see [state and recovery](../install/state-and-recovery.md).

Default private state: `~/.local/state/menagerie/` (override with `--state` or
`MENAGERIE_STATE`).

| Path                           | Contents                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------------------------------- |
| `registry.sqlite3`             | Registry, revisions, operations, sessions, requests, hardware samples                             |
| `deployments/<id>/runtime.log` | Timestamped runtime logs with limited credential filtering; 4 MiB rotation plus one previous file |
| `models/`                      | Managed Hugging Face cache with resume support                                                    |
| `runtimes/`                    | Isolated reviewed source builds                                                                   |
| `registry-backup-*.sqlite3`    | Explicit consistent online registry backups                                                       |
| `opencode-managed.json`        | Generated client provider fragment                                                                |

Credential filtering does not make logs safe to publish: paths, host details, or
unrecognized secret formats may remain. Review any excerpt privately before sharing.

The UI tails the last 64 KiB of runtime logs every two seconds while open. Hardware
defaults to two-second sampling, seven days high resolution, and 90 days retention,
with a configurable 512 MiB **logical-payload** quota each for samples and requests.
That quota does not cap physical SQLite file size. Older samples retain per-minute
memory/thermal extremes. Explicit telemetry purge is in host settings; sessions
and configuration history are separate. Runtime counters are engine-supplied, not
per-request measurements.

Restoring a session creates an inactive deployment. Restoring an activation creates
an inactive deployment with new aliases/ports for review. Unrelated historical
files are not automatically removed. See [state and recovery](../install/state-and-recovery.md).
