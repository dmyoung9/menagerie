# Frontend design system

Contributor reference for components, styling, and accessibility. For daily use,
start with the [user guide](../../README.md).

For canonical measurement units, capacity accounting, and chart selection, see [Data Display and Visualization Standards](data-display-standards.md). This specification complements the component and accessibility rules in this guide.

Menagerie uses **Tailwind CSS v4** (`@tailwindcss/vite`) and the **Base UI**
variant of shadcn/ui. UI changes must preserve routing, polling, streaming,
launch-review consent, and domain calculations.

## Explore and extend the component catalog

Use a Git checkout with Node.js 22 or later:

```sh
cd frontend
npm ci
npm run storybook:setup
npm run storybook                   # Storybook only, localhost:6006
npm run dev:with-storybook          # Vite on 5173, Storybook on 6006
```

The catalog renders the dashboard’s actual components and CSS. The theme and
viewport controls show how the same component behaves in light mode, dark mode,
and narrow layouts. The icon atlas is generated from the dashboard’s Lucide
imports. The appearance palette comes from the deployment picker’s source.

Before adding new UI, check for a shared component or pattern. Extend it with a
reusable variant if several screens need the behavior. Keep domain data and
network actions in the calling screen. Add or update a story alongside a shared
component change. Show normal, disabled, loading, error, and empty states where
they apply. Use synthetic data and callbacks; never connect a story to live
state, models, tokens, or the Menagerie API.

`npm run storybook:check` type-checks the catalog and checks that every shared
primitive has an example. `npm run storybook:build` builds an optional static
preview into `frontend/storybook/storybook-static/`. After that build, use
`npm run storybook:smoke` to check the canvases and interactions in Chromium.
Storybook has a separate dependency lock and opt-in checks. Neither its source
nor its output is included in Menagerie’s release artifacts.

## Reproduce the foundation

The canonical preset is
[`b2v6bT61lS`](https://ui.shadcn.com/create?preset=b2v6bT61lS): Mira,
taupe base, emerald theme, amber charts, Public Sans body, Outfit headings,
small radius, subtle translucent menus, Lucide icons. Both font families are
self-hosted in the built dashboard; no font CDN request is needed.

`frontend/components.json` explicitly selects Base UI with `style: "base-mira"`
and the matching official registry. The CLI reports the derived `base` as
`"base"`. `frontend/preset.json` captures its exact resolved preset (no
fallbacks), and `frontend/src/theme.css` contains the CLI's
unaltered light/dark tokens and Tailwind mappings. The dashboard opens in dark
mode; there is no theme-switching workflow.

From `frontend/`:

```sh
npm ci
npx shadcn info --json
npx shadcn preset resolve --json
npx shadcn preset decode b2v6bT61lS
```

The initial setup was `npx shadcn init --base base --preset b2v6bT61lS --yes`.
To regenerate an existing installation, use `npx shadcn apply b2v6bT61lS` on a
clean branch and review the diff: it can replace component customizations.
Do not approximate the palette manually or switch the base registry to Radix.

## Owned components and local policy

Generated components are **owned source**, not a centrally upgraded UI package:

- `frontend/src/components/ui/`: shadcn source from the matching Base registry.
- `frontend/src/lib/utils.ts`: shared `cn` utility.
- `frontend/src/components/workspace.tsx`: product compositions (guarded dialogs,
  labeled fields, semantic statuses, copying, menus, empty states, route selectors).
- `frontend/src/hooks/use-confirmation.tsx`: asynchronous AlertDialog confirmation
  for engine changes and removal, with no native `window.confirm` dependency.
- `frontend/src/ui.ts`: API/token handling, formatters, domain mapping, and
  compatibility exports; `frontend/src/Json.tsx` owns structured data editing.
- `frontend/src/editor-state.ts`, `frontend/src/navigation.ts`, and
  `frontend/src/hooks/use-resource-preview.ts`: non-component state, navigation,
  and preview helpers, separate from React refresh boundaries.
- `frontend/src/types/`: distinct stored records, editor drafts, serving groups,
  modal states, telemetry, capabilities, history, and resource contracts.
- `frontend/src/contracts.ts` and `frontend/src/decode.ts`: checked wire and JSON
  boundaries. `api` returns `unknown`; `readApi` requires a decoder. Decoders
  retain extension properties while checking the fields consumed by the UI.
- `.agents/skills/`: project-local upstream shadcn and Radix-to-Base skills;
  `skills-lock.json` records their installation source.

Use the project-local CLI, not a global installation:

```sh
cd frontend
npx shadcn docs button dialog select
npx shadcn add @shadcn/component-name
# Inspect upstream changes without discarding local edits:
npx shadcn add @shadcn/button --dry-run
npx shadcn add @shadcn/button --diff button.tsx
```

Use Base UI's `render` composition API, not Radix `asChild`. A Button rendered
as an anchor also needs `nativeButton={false}`. Menu items belong inside their
group and use DropdownMenuItem, not nested Buttons. Select items belong inside
SelectGroup. Dialogs always have a title. Portals own positioning, collision
handling, modal focus, scroll locking, and dismissal.

Local source customizations: Slider
forwards accessible names/value text to thumbs; Sonner receives its theme from
the caller without a Next.js theme dependency; CardTitle retains native heading
semantics; FieldSet allows shrinking below native fieldset min-content width so
long model names do not force mobile editors wider than their viewport.
RSC-only `use client` directives
are removed from owned source in this Vite SPA. Retain these when updating.
Use the shared inline `ChoicePicker` or `OptionPicker` for a single selection.
Short lists use the Base UI Select. Lists with more than twelve choices use an
anchored combobox with search. Keep sheets and panels for forms, detail, and
review tasks, not for a single choice. Disabled choices retain their reason.
Route selectors use ToggleGroup, not incomplete ARIA tabs without panels.
They preserve browser Back and existing hash URLs.

Use `MakeRoom` for keyed card grids and event timelines. Existing items slide
into their new positions and new items fade in over a 500 ms transition. Card
grids add a short, capped stagger. Timelines do not stagger. Keep stable keys
across polling so text changes alone do not move items. Respect reduced motion
and keep focused items and deep-linked events still.

Use `InfiniteFooter` to fetch the next result batch near the end of scroll.
Keep successful pages visible on a refresh or failure, and retry only the failed
page. Use cursor pagination for chronological history. For results already held
in memory for filters or selection, render a batch at a time with
`PagedCardGrid` or an equivalent bounded slice. Defer off-screen layout without
removing focused items or breaking links to a particular event.

Use the shared `StatusBadge` for a read-only operational state and
`InfoChip` for read-only metadata. Both use a border, tinted fill, and matching
ink, with the same text size, icon size, and padding. State badges are
rectangular and use state icons. Metadata chips are pill-shaped and only need
an icon when it helps identify the capability or category.

Use `SegmentedPill` for short groups of related visible selections. Single
selection uses native radios; independent filters use toggle buttons.
Whole groups wrap. A selected segment uses accent ink, tint, and an accent
stroke around each contiguous selected run. Adjacent selected fills touch with
no divider. At a selected/unselected boundary, the selected side draws one stroke. Keep action
buttons separate. Use dropdowns for lists that do not fit a short group.

Use semantic tokens and built-in component variants. There are no legacy global
button/input/table/dialog skin rules. Plain CSS in `style.css`, `catalog.css`,
and `capabilities.css` handles product layout and custom graphics. ResourceMap,
LiveResources, DraftResources, and their attribution/reservation/staleness rules
are retained. Their palette now comes from semantic/chart tokens. MemoryChart
remains a small, responsive SVG: introducing Recharts would add machinery
without improving its existing time-series behavior.

## Loading and freshness

A failed first read is not an empty result. Keep the relevant section in its
loading/recovery state until a current result arrives. After a successful read,
retain the last good content through transient failures, with a visible
recovering state. Stale measurements must not be described as live, and must
not reset editors or move unrelated controls. Reserve space for labels and
graphs that change with live readings.

Use the status snapshot for deployment state rather than polling the same
deployment data from a second endpoint. Keep live status, active-job progress,
and inventory on separate refresh cadences. Fetch historical charts when their
view is opened; live events and action-specific invalidation complement the
periodic fallback.

## Verification

Configuration has six domain cards: Model & runtime, Resources & context,
Generation, Variants, Availability, and Diagnostics & raw, plus a collapsed
Identity strip. Identity and Diagnostics span the full card grid. The ordered
grid is one column below 1200px and two columns above, with `align-items: start`;
do not use masonry packing or hard viewport-height caps for the cards. Keep the
resource forecast separate from requested and observed settings.

Budget at most 16 visible primary controls (up to 18 when both optional component
selectors are present), at most five per card, and one
disclosure level per card. Use native `details`/`summary` in `SettingsSection`
and `CardAdvanced`, keeping content mounted for native validation and find-in-page.
Never nest tuning disclosures. Closed advanced sections count explicit overrides;
do not auto-open merely because values exist. Native validation opens containing
disclosures, and filtering must not unmount drafts. Each card has a one-line purpose.
The Advanced route redirects to Configuration; there is no separate Advanced tab.

Resources owns placement, flash attention/cache and CPU/batching tuning. Model
owns components, MTP tuning, capability evidence/declarations and model facts.
Generation owns output metadata, temperature and the only default-reasoning
selector, with remaining sampling/recommendations in its disclosure. Variants
is collapsed and edits reasoning levels only. Availability owns queue timeout
and private ports in its disclosure. Diagnostics owns raw escape hatches,
unsupported saved values and read-only observations; do not duplicate curated
controls across cards.

Compact numeric controls stay empty when omitted, with engine defaults only in
placeholders. Automatic sentinels and preset buttons write values only when
chosen; Reset removes a key. Never seed defaults, capability hints, recommendations
or observations into a draft merely by rendering. No per-field mode selectors or
separate sampling-preset selector. Unavailable previews preserve manual controls.
Pool engine/device visibility and set policy are edited once; members show a
read-only shared-policy line, while supported child-model settings stay local.

Performance and Generation group their card contents in `FieldSet`, with a
screen-reader legend (the visible title remains in CardHeader) and a `FieldGroup`.
Explicit engine flags are compact `Item` rows (`size="sm"`) in an `ItemGroup`.
`ItemContent` contains the complete vertical `Field`: a `FieldTitle` containing
only the human title, a separate sibling `FieldLabel` containing parenthesized
inline-code flag syntax, then the control,
`FieldDescription` beginning with `default:` and retaining miscellaneous notes,
then `FieldError`. The syntax label targets numeric inputs; radio groups retain
their human title as the accessible name and reference syntax/default notes as
descriptions. The picker uses the same stacked title/syntax/default wording.
The icon-only trash button
belongs separately in `ItemActions`, not inside the field.
Descriptions and errors stay below the controls at every viewport size.
Header Add opens a responsive Drawer of
supported, absent flags (`size="default"`), using leading checkboxes without value
editors. Cancel discards the selection; Add (N) seeds explicit values in the parent
draft. Installed help defaults take precedence over the llama.cpp server README
reference; historical application presets are not engine defaults. Removing a flag
omits it rather than passing a disabled value. Existing explicit values, including
zero and values equal to defaults, remain explicit. Thinking budget is a Generation
flag; max output tokens remains separate client catalog metadata.

TanStack Form owns the editor draft and transient numeric text together; cards
do not create independent forms. A module-level Zod schema checks known flag
types without supplying defaults or stripping extensions. Installed capability
constraints are validated alongside it. Batch comparisons require explicit values
or installed-engine defaults, never reference presets. Numeric controls compose
`FieldGroup`/`Field` with an input and slider. Clearing the input preserves blank
text while typing; blur validates and commits valid numbers without substituting
zero or an automatic sentinel. Submission validates any pending text before
serialization. Invalid text participates in dirty/navigation protection; Discard
resets text and errors. JSON replacements reconcile changed values, capability
refreshes preserve edits, and model membership changes keep buffers with their
original member. Backend validation and wire decoders remain authoritative at
their boundaries.

The Variants editor composes shadcn Item rows in an ItemGroup. Its Add variant
button is inside the expanded card, outside the summary trigger. The default
selector belongs to Generation, not this editor.
Rows have their name in ItemContent and the enablement Switch and overflow menu
in ItemActions.
Custom entries have a secondary Custom badge anchored to the right edge of the
name cell, independent of name length; built-ins and legacy Default do not.
The legacy Default row stays editable and reorderable but has no exposure Switch;
it must not imply control over the client's built-in no-variant Default choice.
Configuration summaries and drag handles are deliberately omitted; editing and
Move up/down live in the menu. Keyed rows preserve control focus across updates.
A Base UI Drawer opens on the right on desktop and from the bottom on narrow viewports;
the owned wrapper is scoped to those directions. Apply updates the parent draft,
not the server. Nested navigation guards protect both unapplied Drawer edits and
the builder draft. New drafts seed common reasoning defaults; existing catalogs
are never reset by merely viewing or saving unrelated settings.
Variants remain visible and editable independently of the Reasoning capability.
Their client exposure/defaults and gateway transformations are independent too;
the declaration is metadata, not a gate on saved variants.

```sh
cd frontend
npm run check
npm run lint
npm run format:check
npm run build
npm test
npx playwright install chromium  # once, if Chromium is not already available
npm run test:ui
```

The browser suite starts its own loopback Vite server, refuses to reuse an
occupied port, and intercepts API calls. Its network guard blocks requests to
other origins. See [testing](testing.md). Checks cover desktop/mobile primary pages,
catalog/download selection, keyboard menus, focus trapping/restoration, dirty
and busy dialogs, engine-reset confirmation, launch consent/tokens, form
validation, multi-model settings, sliders, Select/Switch, polling, SSE, and
resource drill-down. An isolated effect harness also checks API-client replacement,
stale-response cancellation, JSON validation across parent rerenders, and runtime
schema reconciliation without losing edits. Contract tests cover malformed API
responses, invalid JSON shapes, extension round-trips, nullable telemetry, and
multi-model groups without a single alias/profile. The backend suite also feeds
offline ASGI responses through the frontend decoders. Axe checks WCAG A/AA rules and contrast on both viewport
sizes plus the editor and variant dialog. Screenshots/traces are written to
ignored `frontend/test-results/`; CI retains them as fixture-only artifacts.

Automated accessibility checks are not a substitute for testing with an actual
screen reader. GPU compatibility and live inference remain outside this
frontend migration's verification boundary.

### Model details and deployment creation

Installed weights and remote repositories have addressable detail pages. Keep
the model identity and next action visible while readers move among the model
card, weights, companion files, and variants. Neither page should require a
modal to read the details. A repository can link to weights already installed
from that repository; returning to Discover preserves its search.

Quick deploy exposes only the identity, context and client availability needed
to create a deployment. Customize moves the same unsaved draft into a full
workspace. Hardware groups context with concurrency, memory/placement with the
advisory preview, and cache precision with attention. Generation puts common
sampling controls directly on the page. Compatibility puts image input next to
its projector, with the template in prompt formatting. These views never
submit, load, or interrupt a deployment implicitly. Keep typed overrides absent
until edited, and do not reset other sections on navigation.

### Day-to-day deployment status

Client publication is different from enablement, process health, and memory
residency. Use the same publication rule for the gateway and dashboard. Keep
the applied API model ID until a rename takes effect, and do not treat a
ready router as evidence that its model weights are resident. If a native
router has not reported residency, display it as unknown. A shared-runtime
unload names the affected models before offering a graceful unload or immediate
interruption. Disabling client access does not unload weights.

### Automatic refresh

Retry failed read-only inventory requests independently. Refresh promptly after
reconnection or returning to the tab, without aborting a read just to start
another background read. A write can invalidate and replace an older read.
Never turn a background failure into a global toast or substitute an empty
inventory for a response that never arrived. Explain an unavailable initial
view inline and automatically replace it when the first valid data arrives.
Measured telemetry carries its own sample timestamp.

### Model workspace and hardware

Overview is where people decide what to do next. Distinguish first download,
installed weights that need deployment, and models that are already available
to clients. Keep diagnostics accessible directly from Overview and the main
navigation, while putting utilization, processes, and time series on Hardware.
Link load failures to the affected deployment instead of explaining them as a
host-wide problem. The model-specific client shortcut must keep the active ID.

### Responsive file tables

Use `Table responsiveLayout="stacked"` when a primary label needs readable
space on phones and the other columns can become supporting metadata. This is
opt-in; a table whose columns need direct comparison can stay a table at every
width. The shared layout switches on the table's available width, rather than
on a device type. Supply a primary cell, optional selection/action/status
cells, and up to three metadata cells via `data-table-stack`. Keep the same
controls and rows in the DOM, and preserve row, cell and header roles when
the table switches to grid. Repository and installed Files share
`FileEntriesTable` and `FileEntryRow`; don't fork either phone layout.
