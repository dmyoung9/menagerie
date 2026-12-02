# Editing deployments

Start with **Set up model** on Deployments or an installed model. The same wizard
opens with the selected weights prefilled. Deployments lists configured models;
Enabled and Disabled refer to each model's client availability, not its pool.
**Load model** opens launch review for that model. Saving or visiting setup never
installs an engine, runs inference, or starts a runtime by itself.

Setup reuses a compatible, enabled, unloaded runtime with no pending changes.
When eligible runtimes use the same engine, device, and policy, setup prefers
the one already serving the most configured models. If the options differ in
those settings, choose a runtime in **Runtime settings**. If a compatible runtime
is already running and none are available to reuse, setup asks before creating
a separate runtime. You can unload the existing runtime first to reuse it.
No runtime is stopped by the wizard. A new runtime is created atomically with
the model when you save. Multiple installed engines require an explicit choice
for a separate runtime. A suggested port avoids
registered pool ports, but actual availability is checked during launch review.
No suggestion establishes model fit or hardware compatibility.

## Creating a pool

Pool management is optional: expand **Advanced: runtime pools** on Deployments,
then choose **New pool**. A pool is the serving unit: one installed native
runtime, one device, and one shared serving port. The wizard fields are:

- **Name** — the pool's display name.
- **Shared installed engine** — the runtime installation every member will route through.
  Only compatible pool-ready engines are offered.
- **Shared device** — the GPU (or CPU) placement every member uses.
- **Serving port** — the single private port the pool's router listens on. Menagerie
  reserves 8001 and 8017.

**Create pool** saves the empty pool. No members are created yet; models join through
**Set up model**, using **Runtime settings** to select this pool.

## Setting up a model

The **Set up model** wizard runs three steps — **Choose model**, **Review setup**,
and **Make available**.

- **Choose model** selects installed weights.
  If no models are installed, the step shows **Add your first model** with
  **Discover models** and **Add from file**; the setup draft is retained through those
  detours.
- **Review setup** shows the display name (helper: "Used throughout Menagerie and in
  connected clients."), API model, context capacity, and the proposed runtime setup.
  Reusing a pool preserves its device and availability policy. A separate runtime
  uses engine-default device visibility and unloads after five idle minutes.
  **Runtime settings** exposes the pool choice and separate-runtime port.
  If no compatible engine is installed, **Install engine** visits Engines and
  retains the model draft for return; installation still requires an explicit action.
- **Make available** offers:
  - **Make available and load** — saves, enables, and proceeds through the required
    launch review, which lists any deployments that would unload; it does not send an
    inference test.
  - **Make available without loading** — enables on-demand use without an immediate load.
  - **More options → Save disabled** — saves the member disabled.
- A load that requires unloading other work shows **Will unload** in the launch review
  before proceeding. A failed load keeps the saved configuration for review, with
  **View error**, **Edit setup**, and **Try again**.

Completion distinguishes availability from measured inference. Loading completion is
"{name} is loaded and available". The without-loading path shows "{name} is available"
and loads on the first request. A saved-but-not-applied shared change shows "Setup saved.
Changes are waiting to be applied." and a saved-disabled member shows "{name} is saved
and disabled".

## Member settings

Select a member to edit its context, concurrency, cache, GPU placement, and client
capabilities. A member's editor keeps the member's **own** settings — Identity, Model
& runtime, Resources & context, Generation, and Diagnostics & raw — and has **no**
pool-level **Availability** section; loading and client-exposure policy belongs to the
pool. Switching members keeps unsaved changes in the open editor. Context and memory
estimates are guidance, not guarantees that a workload will fit. CPU/RAM offload can
reduce GPU requirements at the cost of performance.

Changing the member's runtime can reset engine-specific settings; review the confirmation
before continuing. Uncommon runtime options and environment overrides are available in
Advanced settings. Only use options supported by the selected engine.

## Pool settings

**Edit pool** (from a pool's Actions menu, or the pool's **Configuration** tab) opens a
pool-settings-only editor. It shows only the settings shared by every member:

- **Name**, **Shared installed engine**, **Shared device**, **Serving port**.
- **Availability** — loading and client exposure, shared by all members:
  - **Mode** — On demand, Pinned, or Evictable.
  - **Priority** — used when deciding which eligible models can make room.
  - **Idle timeout** — for non-pinned on-demand modes.
  - **Can unload to make room for another deployment** — eviction consent.
  - **Enabled for clients** — whether the pool is advertised to clients.
  - **Advanced availability** — queue timeout and private port.
- **Lifecycle owner** and **Maximum resident models**.

Pool settings affect every pool member. Resource estimates are per-model advice,
not individual shares of the pool process allocation. Settings remain editable
while loaded; applying them uses the reviewed pool-wide reload actions described
below. Changing the shared engine resets engine-specific options for every member
and asks for confirmation.

## Per-member enable/disable

The configured-model list offers **Enable** or **Actions → Disable for clients**.
Advanced pool rows also offer **Enable** / **Disable**, toggling that
member's client availability via the pool's member enable endpoint. The confirmation
dialog is titled **Enable {member}?** or **Disable {member}?** and explains the effect:
"Enable this deployment for clients? It will not load immediately." or "Remove this
deployment's models from client discovery? Their configuration will be kept."
Disabling a member keeps its configuration; it is not uninstalled and does not unload
the pool.

## Chat template override

In the deployment wizard and the member editor, the **Chat template** setting defaults to
**Inherit model default** (engine default if the model default is Automatic). Choose a
specific template to override it for that deployment only; the model default and every
other deployment are untouched. The **Effective:** line shows what will actually run,
and notes "not available" if the chosen file is missing or failed to download.

## Loading policy

Loading and client-exposure policy is owned by the pool and inherited by its members.
Native pools use on-demand residency: members load when a client requests them.
Allowing eviction permits an eligible member
to unload to make room for other work. Memory accounting is advisory for manual and
on-demand loading; there is no uncertainty permission or capacity acknowledgment. Manual
launch review asks for consent to proposed unloads.

## Saving and leaving

Model and shared-pool settings remain editable while running. Unloaded pools offer
**Apply**; loaded idle pools offer **Apply and Reload**. Busy pools offer
**Apply and Reload when Idle**, or **Apply and Reload Now** with explicit confirmation
of request interruption. The old configuration and API ID remain active until application.
Reload affects the whole pool and loses cached context; models load again on demand.
Membership changes require unloading first.
Invalid input prevents saving; a failed save leaves the draft open. A stale revision
offers **Review changes** without dropping edits.

Queued application waits up to 30 seconds for current requests. New requests for that
runtime wait within their request queue timeout; other runtimes keep serving. Timeout,
cancellation, changed consent, or startup failure retain pending edits. Startup failure
attempts to restore the prior runtime configuration and reports the restoration outcome.
After a daemon restart, interrupted operations require fresh review; they are not
silently replayed or reported as applied.

Editors warn before discarding changes. Drafts do not survive a page reload. The setup
wizard retains its draft during explicit engine and acquisition detours; other editor
navigation still requires saving or discarding unsaved edits.

Paths entered with **Add from File** refer to files on the Menagerie host, not files
uploaded from the browser's device. See [operations](operations.md) and [multi-model
deployments](multi-model-deployments.md).
