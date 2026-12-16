# Contributor guide

For installation and daily use, start with the [README](../../README.md).
This page describes source development; [testing](testing.md) defines isolation
and opt-in checks, and [release validation](release-validation.md) defines release gates.

## Architecture

Menagerie contains a FastAPI daemon (`controlplane/`), a bundled React/Vite
dashboard (`frontend/`), and an OpenCode discovery plugin (`plugins/opencode/`).
The CLI is an HTTP client; the daemon owns model lifecycle. `Manager` serializes
admission and process ownership. `Store` uses SQLite WAL, revision checks, and
history. Serving deployments own shared loading/eviction policy; model instances
retain their engine configuration snapshots and stable aliases.

Runtime suppliers/forks are installation provenance, not adapter families.
`engine_catalog.py` declares each installable source as a protocol, a release tag
pattern, and per-system asset patterns with an optional runtime companion; adding
a supplier is a declaration, not a new engine literal or adapter branch.
`runtime_protocol.py` defines the small CLI/observation boundary and advertised
mechanisms. `runtime_pool.py` renders explicit native model presets and validates
pool policy. Capabilities are tied to executable hashes, not repository names.
Native pools use one process owner, pool-local routing/residency, and aggregate
process telemetry. This pool-only build opens only layout-4 registries. Older
state must be preserved together with its application for rollback; choose a
fresh state directory instead of migrating it.

The hardened user service only grants writes inside its state directory. Keep
registry migrations independent of writable system temporary directories: stream
scalar history counters rather than grouping/sorting large session JSON blobs.

Resource accounting is advisory. `controlplane/resources.py` derives only file
size and metadata-backed KV values, preferring retained process peaks with no
margin. Execution fingerprints exclude names/catalog/revisions and include engine,
artifact, configuration, raw arguments and placement. Legacy session snapshots are
read through the same fingerprint calculation without rewriting restoration data.
`GET /api/history/resources?artifact_id=ID` returns configuration groups, per-pool
measured counts/mean/max peaks, date ranges and individual runs, including failures.
Groups identify requested configuration; automatic settings can differ between runs.
Each run retains its last native observation separately. Pool-aggregate process peaks
are excluded from per-model history and estimates.
Missing measurements are null. The monitor prunes expired/quota-excess resource
fields separately from restorable session configuration. Resource summaries have
the same per-category `summary_days`/`history_quota_mib` bounds as requests/samples.

Backend API contracts are in `controlplane/schema.py`. Frontend wire decoders
are in `frontend/src/contracts.ts`; domain types are in `frontend/src/types/`.
Use the [frontend contributor reference](frontend-design-system.md) when changing
components, styling, contracts, or accessibility behavior.

### Publishing the share preview

GitHub Pages serves the root of the independent `gh-pages` branch. Build with
`npm ci` and `npm run build:pages` in `frontend/`. Run `npm run test:ui -- share-landing.spec sharing.spec`
to exercise the preview and the dashboard with synthetic links. The preview
uses the dashboard's share schema. Publish compatible reader changes before
shipping new link formats. Keep old links readable.

Inspect `build/pages/` at the repository root, including its source and license
files. In a separate clean worktree of `gh-pages`, replace the generated site
with that directory's contents (including `.nojekyll`), review the diff, commit
and push to `gh-pages`. Verify the published HTML and hashed assets. To roll
back, revert the site commit on that branch. Never publish the dashboard build.

### Hugging Face Discovery search

Discovery uses the Hub's trending order by default, rather than ranking by
download count. Format and publisher filters go upstream before results are
limited. A pasted model URL looks up the exact repository without applying browse
filters and is never fetched as an arbitrary URL. The app requests bounded pages and keeps the last good result
set on transient errors. Since the Hub ranking can change between pages, the
dashboard deduplicates repositories. An exact repository lookup keeps a direct Hub link.

### Discovery download suggestions

The Hugging Face build picker can highlight a complete GGUF from the pinned
manifest, ranked by weight file size (not by quality). It uses a fresh snapshot
of free VRAM on one device at open, subtracts the configured GPU headroom plus
a runtime cushion, and budgets for known projector files. It does not sum RAM
or VRAM across devices, assume CPU offload, estimate a particular context size,
or include unselected optional draft files. Unknown sizes or unresolved projector
candidates do not produce fit claims. The picker remains fully manual when no
credible suggestion is available. Once open, live telemetry does not move the
suggestion or replace the selected file. This is download guidance only; runtime
admission and placement remain separate.

### Stopping model downloads

`POST /api/downloads/{id}/stop` only stops an active model download, never a
runtime, deployment, or unrelated job. A running request becomes `STOPPING`
until its isolated Hub transfer process exits. `CANCELLED` means the transfer
has stopped. If completion wins the race, its original result remains visible.
Verified files remain in the cache; retry is explicit and partial-byte reuse
depends on the transfer backend. Cancelling the parent coroutine alone is not
sufficient to stop Hub's blocking or native transfer code.

### Download file handling

The isolated Hub worker uses `download_io.py` for HTTP transfers on all platforms.
Known sizes within the Hub HTTP limit use this path; native Xet can bypass it for
other sizes. Snapshot files transfer one at a time. For files of at least 64 MiB,
one writer thread accepts up to four pending chunks (1 MiB total). A full queue
blocks the network reader. Seek, truncate and flush drain the queue. The Hub
owns file closure and cache promotion. The portable writer flushes Python buffers
at completion; the operating system manages disk writeback.

On Linux, `linux_writeback.py` additionally submits one 1 MiB writeback window
while filling the next, falling back to pressure-based pacing when range
writeback is unavailable. The optional curl transport requires a separate
Linux process group for cancellation.

Run `uv run --no-sync python -m pytest -qs tests/bench_download_writeback.py`
on Linux for a temporary 96 MiB loopback transfer and a separate Stop probe
with a paused sender. It checks the completed bytes and reports worker speed,
concurrent in-process status latency and host-wide NVMe flush counters.
The test replaces repository discovery and registration. It measures neither
CDN throughput nor browser paint time. Compare on the same filesystem.

### Serving deployment contracts

`deployment` records retain per-model process/history identities; `deployment_set`
owns membership and shared policy. Installed model artifacts are reusable; runtime
instances have a single lifecycle owner.

- `GET /api/serving-deployments` provides the unified serving view, including
  `changes_pending` on a pool and each member that has a retained proposal.
- `POST /api/deployment-sets` saves shared policy and inline `members`, with
  `name`, `alias`, `port`, and `configuration`. Existing members include their
  instance `id`; new members omit it. `?expected=REV` guards updates. A pool save
  replaces the whole shared configuration: send every shared field, and use an
  explicit `null` (for example `gpu`) to clear an optional setting. An omitted
  field is rejected rather than treated as unchanged.
- `/api/serving-deployments/{id}/validate`, `/start`, `/stop`, and `/enabled`
  operate on complete serving units. User starts require the reviewed `plan_token`.
- Membership changes require the pool unloaded; removal deletes the member record,
  retaining its installed weights. Only native router pools may be created.

### Deployment live readings

`GET /api/deployments/{id}/live` streams replaceable snapshots for an open
deployment Overview: its in-flight count, current and last measured throughput,
short trend, and verified expert aggregates when enabled. It is scoped to one
deployment, coalesces changes at up to four updates per second, and begins each
connection with current state. There is no replay requirement or retained event
queue. Subscriber count is bounded; periodic heartbeats keep idle streams
detectable. Samples contain no request content.

Keep the polling endpoint as the fallback when push is unavailable. Hardware
sampling, the registry and the operation stream stay on their own cadence.
Push shortens transport delay but does not change model load time or native
sampling cadence. Where expert capture is enabled, a new report can wake a
targeted identity check before the general status poll. The app validates the
router worker and configuration before sending any expert data. It coalesces
these checks per router, only while a subscribed model is active. The fast
path does not write the sample to disk; normal readiness remains the fallback.

### Desired changes and queued application

- `GET /api/deployments/alias/suggest?name=` returns the deterministic
  `{alias, base, mode: "generated"}` slug preview against current deployment
  aliases, including pending aliases. `exclude=ID` excludes the edited model.
- `GET /api/deployments/{ident}/pending` reports desired-vs-applied status for
  a unit (and its pool): `op`, `desired_rev`, `applied_rev`, `pending`,
  `scope_fingerprint`, `affected_ids`, `affected`. Model setup stages separate
  desired rows while the live registry continues routing the applied configuration.
- `POST /api/model-setups?expected=REV` creates or updates a model setup. New
  members explicitly target an unloaded pool. Active configuration edits stage
  snapshots without mutating live routing or process ownership. Shared pool edits
  use `/api/deployment-sets` and the same reviewed application lifecycle.
- `POST /api/deployments/{ident}/review-apply` validates the desired overlay and
  binds consent to configuration, dependencies, affected scope and unload consequences.
- `POST /api/deployments/{ident}/request-apply` queues a reviewed apply,
  taking the `token`, `scope_fingerprint`, and mode (`apply`, `reload`, `idle`,
  or `now`) captured during review. `now` also requires `confirm_interrupt: true`. It
  revalidates scope and the launch plan immediately before applying, so stale
  consent is never used, and returns the queued `op` plus a `job_id` for
  progress polling.
- `POST /api/deployments/{ident}/cancel` cancels a queued apply before it
  begins; the saved change remains pending for a fresh review.
- `POST /api/deployments/{ident}/discard` deletes the proposed configuration and
  its operation, preserving the authoritative live configuration.
- `GET /api/deployments/{ident}/action-scope` returns
  `{is_whole_unit, multi_model, member_level, scope_label}` so a pool-level
  action is never labeled as a per-model action.
- `GET /api/deployments/{ident}/eligibility` returns the hard errors that
  block pool membership; nothing is auto-changed to fit.
- `GET /api/deployments/{ident}/eviction-candidates` lists idle,
  policy-eligible unload candidates for this unit; candidates are always
  consent-gated and never include the unit being loaded.

Member stop actions expand to complete membership. Native-pool members can change
client availability independently without stopping the process. Loaded shared-policy
edits require reviewed pool reload. `/api/deployments/{ident}/load-model` requires a
reviewed launch token and observes selected native-pool residency before completion.
Review tokens include membership and policy revisions. Preserve atomic rollback,
independent aliases/ports for reused weights, and inactive history restoration.
See `tests/test_deployment_sets.py` and `tests/test_multi_configuration.py` for
fake-runtime regression coverage, not live GPU acceptance.

### Configuration presentation contracts

Runtime option schemas expose additive `presentation` annotations: category,
owner, mode-specific ownership, omission support, known explicit automatic values,
request override support, and annotation provenance. These describe the adapter's
CLI mapping; they are not claims of successful model or hardware verification.
For llama.cpp, the existing model-server options are process startup settings in
standalone mode and child-model preset settings in native-pool mode. Router
policy (`max_loaded`, eviction consent and membership) remains owned by the pool,
not by these child presets. Other engines do not inherit that pool mapping.

Executable capability responses include structured feature advertisements beside
the legacy mechanism map and discovered flags. A supported advertisement means
the installed help exposes the mechanism, not that any model or device has passed
inference acceptance. Missing CLI evidence remains unknown. Schema-help caches
include the executable filesystem fingerprint as well as installation revision;
on refresh, the saved executable hash is checked before executing help. Replacing
the binary invalidates cached help and requires registering the updated
installation. This does not fingerprint dynamically loaded libraries or drivers.

Keep the following values separate:

- **Unspecified/inherited:** the key is absent from `Profile.config`; do not
  materialize schema defaults, recommendations, or observations when saving.
- **Automatic:** an explicitly selected engine sentinel remains a saved value.
  For llama.cpp, context `0` requests the engine's model-derived context,
  parallel `-1` requests automatic slot selection, and GPU layers `auto` requests
  automatic offloading. None is equivalent to omission or a guaranteed fit.
- **Explicit:** retain concrete values, including zero and values equal to a
  default. Removing an override removes the key rather than substituting null.
- **Observed:** facts from the current runtime session remain operational
  `runtime_observation` records, never configuration defaults or revisions.
- **Estimated:** resource estimates remain advisory and are not requested or
  observed allocations. Aggregate native-pool peaks remain pool-level facts.

`Capability` and `CapabilityEvidence` define the shared structured finding
contract, with supported/unsupported/unknown status and retained source evidence.
They are a foundation for discovery integration, not a replacement for existing
catalog declarations or a claim that the current hint endpoint resolves effective
deployment support. Missing metadata must resolve to uncertainty, not rejection.

## Checks

Prerequisites: Python 3.12+, uv, Node.js 22+, npm, and Git. Install dependencies
through trusted channels. From the repository root:

```sh
uv sync --locked --no-install-project
uv run --no-sync ruff check .
uv run --no-sync ruff format --check .
uv run --no-sync python -m pytest -q
```

From `frontend/`:

```sh
npm ci
npm run check
npm run lint
npm run format:check
npm run build
npm test
npm run test:ui
```

The browser suite requires Playwright Chromium; provision it separately with
`npx playwright install chromium`. It starts its own loopback Vite server and
refuses an occupied port. No installed Menagerie daemon is needed.

From `plugins/opencode/`:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm run format:check
npm test
```

Use Ruff/Prettier to format only files changed for the task. The package scripts
and `.github/workflows/checks.yml` are authoritative for the current check set.

## Dashboard iteration

From `frontend/`, run `npm run dev`. Vite has no API proxy. Use the browser
fixtures for UI-only work; do not point development tests at a personal daemon.
A checkout daemon serves `frontend/dist/`; build it before expecting the dashboard
to be available. An installed wheel contains its own dashboard assets.

From a checkout use `.venv/bin/menagerie` or `bin/menagerie` rather than an unrelated
global executable. Starting a daemon against real saved state is an operational
action, not a test prerequisite. Use temporary state and non-conflicting ports.

## Installed-artifact check

`uv build` builds the frontend and produces a wheel and source archive. Running
the wheel needs no Node. Create a fresh environment outside the checkout:

```sh
uv build
check_dir="$(mktemp -d)"
uv venv "$check_dir/venv"
uv pip install --python "$check_dir/venv/bin/python" dist/menagerie-3.1.0-py3-none-any.whl
"$check_dir/venv/bin/python" scripts/check_wheel.py
```

The checker uses temporary HOME/XDG/state and ephemeral ports. It verifies the
CLI, assets, API, plugin installation, export, diagnostics, backup, and shutdown
with synthetic telemetry and without loading models. Remove only the check
environment you created when done.

Check the source archive as well as the wheel. See [testing](testing.md)
before any installed-client, container, or live-inference check. Backend/plugin
catalog contracts must remain compatible; a plugin disk update does not reload
a running client server.

Version alignment, release artifacts and tag-triggered publication are described
in [releasing](releasing.md). Container deployment is documented in [Unraid](../unraid.md).

## Native Windows packaging (contributors)

Build on Windows x64, with Node 22+, uv/Python 3.12, and Inno Setup 6.6+ available.
`uv build` produces the wheel with dashboard/plugin assets. Install that wheel and
the locked `windows-build` dependency group in an external packaging environment,
then run `scripts/build_windows.py` with that environment's Python. The script
freezes the installed package, not checkout imports. See the Windows job in
`.github/workflows/checks.yml` for the exact build contract.

The ordinary installer is emitted under `dist/windows/`; temporary PyInstaller
output belongs in ignored `build/windows/`. The GUI and CLI share a payload.
`scripts.check_windows_distribution` inspects text, nested archives and embedded
Menagerie code; human review of dependencies, licenses and binary provenance is
still required. Python and distribution license metadata travel with the payload.

CI also builds a private synthetic `0.0.0` installer with a distinct build manifest
to test in-place replacement. It is never a release asset and is not evidence of
compatibility with a historical Windows release. For a real baseline use
`scripts.check_windows --baseline PATH --installer PATH --worker PATH` with explicit
local inputs. The worker is a frozen `tests/fake_runtime.py`, never an inference
engine. Run this only in a disposable Windows test account: installer checks create
Start Menu/uninstall entries before cleaning them up.

### Optional uninstaller data removal

Inno Setup collects independent choices and invokes the bundled CLI only after
final uninstall confirmation, before application executables are removed. The
offline `remove-data` helper requires explicit categories and `--confirm`, verifies
state ownership, holds both launcher/daemon locks, preflights all selected paths,
and never obtains deletion targets from registry model/runtime records. Settings
are removed last, so an earlier file-removal failure retains recovery metadata.

Silent uninstaller flags are `/REMOVESETTINGS=1`, `/REMOVEENGINES=1`,
`/REMOVEMODELS=1`, `/REMOVECACHE=1` and `/REMOVELOGS=1`. Any such selection also
requires `/CONFIRMDATAREMOVAL=1`. Without those flags, silent uninstall retains
data. The CLI equivalent is `menagerie-cli.exe remove-data --state PATH --remove
CATEGORY --confirm`; repeat `--remove` for multiple categories. Valid categories
are `settings`, `engines`, `models`, `cache` and `logs`. Do not run these commands
against personal state as a verification shortcut.

Native installed checks verify unchecked interactive defaults/cancellation,
silent confirmation, each category and all categories together, retained external
models/unknown files, and refusal to follow a synthetic Windows junction. Unit
tests use isolated synthetic registries and cover consent, lock exclusion,
link handling, partial-failure recovery and category isolation. No real user data
is removed in ordinary verification.
