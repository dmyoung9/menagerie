# 3.x compatibility reference

This contributor reference freezes the inputs for the 4.0 conformance work.
It does not authorize a breaking change or claim that 4.0 has reached parity.

## Reference commits

| Reference | Immutable commit | Purpose |
| --- | --- | --- |
| Released `v3.5.0` (peeled tag) | `40aa911a3d22673a402b807c6ae3a60d5444c19e` | Released surface inventory |
| `develop` comparison | `34ee0a2953e49abbdb9aca55608f047bae1db765` | Executable reference and later 3.x additions |

The version string alone cannot distinguish these inputs. Both report 3.5.0.
Use the commit, not the current tip of `develop`.
Source and fixture reads use UTF-8 explicitly, including Git subprocess output.
Inventory hashes do not depend on the host's default text encoding.

## Surface matrix

The complete, machine-readable [surface inventory](../../tests/fixtures/compatibility/surfaces.json)
contains the source, declaration schema and family for each surface. `release`
and `develop` are independent inventories. `additions_or_changes` and
`removed_or_changed` retain the exact delta. A changed declaration appears on
both sides. An entry present only in the comparison is not a released promise.
The inventories contain 496 released rows and 511 comparison rows. Rows include
source hashes and source-specific environment references, not just route keys.

Read each inventory row together with its family row below. This join defines
its consumer, error contract, replacement, delivery owner and disposition.
The route key includes the method and full path. Router prefixes are expanded.
WebSockets have the `WEBSOCKET` method. Stream declarations have the `sse`
transport. All other handlers use `http`; chat may select SSE by request.
`MOUNT` records a mounted application prefix. `availability` identifies
dashboard-asset and missing-dashboard branches. Runtime comparisons inspect
registrations, including hidden routes and nested routers, not OpenAPI alone.

**Disposition:** **P** preserves a public contract; **D** preserves dashboard
compatibility; **S** preserves stored data or local integration behavior.
**Replacement:** **M** means an adapter to the versioned management contract
specified by #191; **N** means retain the existing external spelling; **L**
means preserve the local format or provide an explicitly reviewed migration.
No entry authorizes retirement. An unconsumed implementation detail is not
automatically a public promise; #191 must document any decision to retire it.

**Error contracts:** **B** is the shared HTTP boundary: foreign Origin or host
is denied with 403 and `{"error": string}`; unsafe `/api/` requests also require
the current process token. **R** adds missing-record 404, invalid-value 400,
revision conflict 409 (`error`), and FastAPI validation 422 (`detail`). **G**
retains the gateway's protocol-specific errors and WebSocket denial/close.
These error families are alternatives, not one uniform envelope. Do not
translate every 422 into `error` or every application error into `detail`.

| Inventory family | Consumer | Schema authority beyond row declaration | Errors | Replacement | Owner | Disposition |
| --- | --- | --- | --- | --- | --- | --- |
| daemon | health probes, metrics, docs, dashboard shell | `api.py`, OpenAPI, metric text, static assets | B | N | #196 | P |
| status | dashboard, CLI | status handler, `frontend/src/contracts.ts` | B | M | #196 | D |
| app-updates | dashboard | `app_update_routes.UpdateRequest`, `app_updates.UpdatePreferences`, update state | B, R | M | #214 | D |
| backup | CLI, dashboard | backup handler, SQLite archive | B, R | L | #195 | S |
| benchmarks | dashboard Compare | `benchmark_api.CompareBody`, result report | B, R, busy 409 | M | #203 | D |
| capabilities | setup dashboard | capability preview body and evidence | B, R | M | #194 | D |
| catalog | Discovery dashboard | Hub query and manifest projections | B, R, upstream errors | M | #199 | D |
| deployment-sets | pool editor | `schema.DeploymentSet`, complete shared fields | B, R | M | #200 | D |
| deployments | model detail, lifecycle and activity | `schema.Deployment`, review tokens, live SSE | B, R | M | #200 | D |
| downloads | Discovery progress and Stop | download bodies, job state | B, R | M | #199 | D |
| engines | engine picker | catalog, release and installation projections | B, R | M | #198 | D |
| events | activity dashboard | event history, origins and SSE envelopes | B, R | M | #203 | D |
| gateway | inference clients, plugin | `/v1/models`, chat, SystemOne, realtime | B, G | N | #202 | P |
| history | history dashboard | sessions, activations, resource and request history | B, R | M | #203 | D |
| integration | CLI, OpenCode setup | catalog rows and managed provider fragment | B, R | N | #205 | P |
| model-setups | setup wizard | model setup body, desired/applied snapshots | B, R | M | #204 | D |
| models | library and setup dashboard, CLI | artifact, templates, update and storage projections | B, R | M | #204 | D |
| registry | dashboard runtime/settings reads | kind projections, `schema.py` | B, R | M | #191 | D |
| resources | setup dashboard | resource preview body, advisory estimates | B, R | M | #194 | D |
| runtimes | engine setup dashboard | runtime body, schema and capabilities | B, R | M | #198 | D |
| serving-deployments | dashboard, CLI | whole-unit plan, start/stop/enabled bodies | B, R | M | #201 | D |
| settings | settings dashboard | `schema.Settings`; reject unknown fields | B, R | M | #196 | D |
| shared-deployments | share import dashboard | `shared_deployment.py` versioned share validation | B, R | M | #204 | D |
| storage | storage dashboard | model/companion inventory and removal previews | B, R | M | #197 | D |
| templates | template editor | template assets and optimistic revisions | B, R | M | #204 | D |
| cli | operators, scripts | frozen parser grammar and exit rows; `cli.py` | 0 success; 1 failure; 2 usage; 130 interrupted; service/daemon may propagate status | N | #205 | P |
| configuration | saved state, setup and settings clients | annotated fields, defaults and constraints in `schema.py`, Compare and update request/preferences bodies | validation/revision conflict | L | #192 | S |
| environment | CLI, service and plugin integration | referenced environment names; source defines defaults | invalid configuration, no secret values in fixtures | N | #193 | S |
| files-links | rollback, export and desktop consumers | literal names in source; see format limits below | refusal without consent; preserve unrelated files | L | #195 | S |
| clients | dashboard wire decoders, OpenCode plugin, share links | exported symbols plus source hash | decoder rejection; invalid share rejection; bounded transport errors | N | #205, #211 | P |
| distribution | Linux installer, Windows installer/uninstaller | switches, parameter names and source hash | nonzero exit; explicit data removal consent | N | #216, #217 | S |

### Reading the non-HTTP entries

- `CLI grammar` retains the complete parser function, including command loops,
  positional arguments, shared options and subcommand choices. Exit rows describe
  the top-level convention. `tests/test_cli.py` verifies failure and approval behavior.
- `config CLASS.FIELD` retains the annotation, default and constraint expression.
  Inherited policy fields remain entries on their defining class.
- `env NAME` means a referenced name, not permission to expose its value. The
  inventory includes direct environment reads, prefixed references, runtime
  `ENV_KEYS`, the runtime environment allowlist, update verification/child
  environment construction and literal keys assigned through child `env`
  mappings. This includes host integration names such as `PATH` and `LANG`,
  not just Menagerie options. It does not evaluate arbitrary computed names.
- `file/link NAME` records bare Python literal filenames with `json`, `jsonc`,
  `sqlite3`, `zip`, `txt`, `ini`, `toml`, `yaml`, `yml`, `log`, `pid` or `lock`
  suffixes, and literal `menagerie://` prefixes. It is not a complete path or
  file-format schema. Computed backup/export filenames, extensionless markers
  and directory layouts require the owning implementation and its existing tests.
- TypeScript source hashes freeze decoder and plugin behavior beyond symbol
  names. They also detect changes to share versions and generated links.
- Source hashes for `api.py`, `benchmark_api.py`, `cli.py`, `schema.py`,
  `app_update_routes.py` and `app_updates.py` force review of behavior changes
  behind unchanged declarations. Annotated `UpdateRequest` and
  `UpdatePreferences` fields are also separate entries; hashes retain validation
  policy such as rejection of extra fields.
- Linux shell switches and Windows `{param:...}` options are inventoried.
  Inno Setup's built-in switches remain governed by the installer toolchain.
  The whole installer source hash detects changes outside argument spelling.

The later comparison adds storage removal projections, event history/origins,
observed fit, installed-model update checks, appearance, member unload, share-file
validation and the desktop CLI command. It also changes existing event and
request-history signatures, wire decoders and sharing behavior. Use the JSON
delta for the exact set; do not infer unchanged behavior from an unchanged route.

## Executable replay

Run from a checkout with the locked development dependencies:

```sh
uv run --no-sync python -m pytest -q tests/test_compatibility_baseline.py
```

The existing CI backend command discovers this test without workflow changes.
The suite creates a layout-4 registry under pytest's temporary root. Its
[records](../../tests/fixtures/compatibility/layout4.json) contain a fake engine,
synthetic weights, one stopped model and its native pool. The engine path is
deliberately not executable. No server lifespan or runtime starts. HTTPX calls
the ASGI app in process; no listener or fixed port is opened. Shared fixtures
replace telemetry and block non-loopback network access.

The replay checks both model-list spellings against an
[exact catalog](../../tests/fixtures/compatibility/catalog.json), the generated
provider's model ID, a missing-record error and preservation after reopening
SQLite. It preserves configuration sentinels, revisions, ordering and the
difference between an absent key and an explicit null. It also preserves an
unrelated synthetic client file.

Each HTTP API family has a foreign-Origin denial assertion with an exact,
non-disclosing error envelope. Direct in-process WebSocket probes separately
test foreign Origin, a non-loopback listener and a non-loopback peer. Each must
close with code 1008 and the expected reason, without accepting a stream.

The [mocked upstream search replay](../../tests/fixtures/compatibility/upstream-search.json)
replaces the Hub SDK boundary, not the Menagerie handler. It supplies synthetic
repository metadata and checks forwarded search arguments, pagination, gated
status, modality projection and exclusion of an upstream-only field. The fake
does not construct an authenticated SDK client or connect to the Hub.

Registration tests exercise both controlled asset branches, nested hidden
multi-method routes and an additional WebSocket registration. Missing assets
are excluded only when the fixture explicitly has no dashboard build.
Mutation probes demonstrate four failures:
a removed registered route, an extra private field, a changed served model ID,
and a changed error envelope. These are contract-oracle checks, not successful
engine or GPU acceptance.

Normalization replaces only explicit field paths and typed scalar values supplied
by the caller. Only clock and job-ID fields are allowed. It never drops fields,
sorts arrays, normalizes revisions or masks model IDs. The catalog replay needs
no normalization. Extend the allowlist through review if #190 needs additional
variable fields. Do not apply a global UUID/date regular expression.

### Replay the pinned reference without external services

1. Verify both immutable commits are available in the local Git object database.
2. Export `34ee0a2953e49abbdb9aca55608f047bae1db765` with `git archive` to a
   new temporary directory outside the checkout.
3. Copy `tests/compatibility_inventory.py`, `tests/compatibility_replay.py`,
   `tests/test_compatibility_baseline.py` and `tests/fixtures/compatibility/`
   from this change into that directory. Copy this matrix to the same relative
   documentation path so the delivery-mapping check can read it.
4. Run the command above with the locked reference environment's Python:
   `python -m pytest -q tests/test_compatibility_baseline.py`.
5. Delete only that temporary export after recording the reference SHA, Python
   version, test result and target.

The pinned export demonstration passed all 43 baseline tests on Linux x86-64
with Python 3.12.13. The export contained unchanged reference production files
plus the compatibility test files, fixtures and this matrix. No external service
or inference engine was used.
The baseline also passes with an ASCII process locale and with cp1252 fallback
decoding emulated for Python text I/O and subprocesses. The regression fixture
contains non-ASCII UTF-8 source and checks checkout and Git-source decoding.
Emulation is not native Windows acceptance.

Keep the reference's `tests/conftest.py` and isolation support. Do not point the
harness at an installed daemon, a real registry or a model library. The released
tag is inventoried independently; this replay targets the pinned comparison,
not an assertion that all later additions existed in the release.

## Delta review

1. Select an exact new 3.x commit. Record its SHA in the compatibility change.
2. Emit an inventory with
   `python tests/compatibility_inventory.py --ref NEW_SHA`.
3. Compare it with the frozen `develop` list. Review changed declarations,
   removed symbols and full contract-source hashes as well as new route keys.
4. Compare the source diff for changed behavior behind unchanged declarations.
5. Add a synthetic response or negative replay for each consumer-visible change.
6. Assign the change to a family owner above. Obtain a #191 decision for any
   proposed break; do not silently accept new expected output.
7. Run the isolated pinned demonstration and the scoped suites.
8. Update both inventories, delta and reference SHAs in one reviewed change.

`python tests/compatibility_inventory.py --baseline` reproduces the current
two-pin snapshot. The normal test reads committed fixtures; it does not consult
Git, a moving branch or the network.

## Evidence limits and delivery ownership

| Remaining evidence | Delivery slice |
| --- | --- |
| Cross-implementation transport runner, additional variable-field mappings, latency comparison and stream cancellation replay | #190, #220 |
| Complete response schemas, family-specific error examples, versioned replacements and any retirement decisions | #191, #223 |
| Actual legacy database imports, history breadth, interrupted migration, backup and rollback | #195, #214 |
| Fake process lifecycle and gateway stream/realtime parity across implementations | #201, #202, #220 |
| Mocked acquisition, storage cancellation, removal and template workflows across implementations | #197, #199, #204, #220 |
| Dashboard decoder execution and installed-client activation | #205, #211, #220 |
| Native installer switches, deep-link registration, filesystem and OS portability | #216–#219, #222 |
| Complete denial/grant matrix, redaction beyond the captured projections | #221 |

The baseline captures the declared source surface within the extraction limits
above, but executes only the replay described above. Existing per-feature tests
provide additional reference behavior; they do not substitute for Rust parity evidence. No live
inference, installed-client, container, native Windows or hardware acceptance is
implied. Keep the working 3.x application and state until the release gates pass.
