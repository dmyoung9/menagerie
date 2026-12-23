import { PagedCardGrid } from './components/paged-card-grid';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InfoChip } from '@/components/label-patterns';
import { EngineGlyph } from '@/components/engine-glyph';
import {
  Drawer,
  DrawerContent,
  DrawerClose,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { useIsMobile } from '@/hooks/use-mobile';
import { Boxes, X } from 'lucide-react';
import './catalog.css';
import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { api, readApi, message } from './ui';
import { engineCatalog, job as decodeJob } from './contracts';
import type { EngineCatalogEntry, EngineRelease, Job, Runtime } from './types';

function versionOrder(value: string) {
  const build = /^(?:prism-)?b(\d+)(?:-[0-9a-f]+)?$/.exec(value);
  if (build) return { scheme: 'build', parts: [Number(build[1])] };
  const release = /^v?(\d+)\.(\d+)\.(\d+)(?:\.post(\d+))?$/.exec(value);
  if (!release) return;
  return {
    scheme: 'release',
    parts: [
      Number(release[1]),
      Number(release[2]),
      Number(release[3]),
      Number(release[4] ?? 0),
    ],
  };
}

function installedFamily(recipe: EngineRelease, runtimes: Runtime[]) {
  return recipe.source
    ? runtimes.filter(
        (runtime) =>
          (runtime.managed?.source ?? runtime.engine) === recipe.source &&
          runtime.managed?.backend === recipe.backend,
      )
    : [];
}

function isStableUpdate(recipe: EngineRelease, runtime?: Runtime) {
  if (!recipe.stable_version || !runtime) return false;
  const target = versionOrder(recipe.version);
  const installed = versionOrder(runtime.version ?? '');
  if (!target || !installed || target.scheme !== installed.scheme) return false;
  const first = target.parts.findIndex(
    (part, i) => part !== installed.parts[i],
  );
  return first >= 0 && target.parts[first] > installed.parts[first];
}

export function EngineCatalog({
  runtimes,
  jobs,
  recommended,
  actions,
  installQueued,
  headingId,
  cards = false,
  initialRecipe,
}: {
  runtimes: Runtime[];
  jobs: Job[];
  recommended?: string;
  actions?: ReactNode;
  headingId?: string;
  cards?: boolean;
  initialRecipe?: string;
  installQueued?: (recipeId: string, receipt: Job) => void;
}) {
  const [engines, setEngines] = useState<EngineCatalogEntry[]>([]),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [submitted, setSubmitted] = useState<Record<string, Job>>({});
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>();
  const mobile = useIsMobile();
  const opener = useRef<HTMLButtonElement | null>(null);
  // Keep the acknowledged job visible until the normal job feed catches
  // up. Subsequent updates and reopened pages use the durable job record.
  const latest = new Map(Object.entries(submitted));
  for (const job of jobs) {
    const id = job.engine_recipe_id;
    if (!id) continue;
    const before = latest.get(id);
    if (!before || before.id === job.id || before.created_at < job.created_at)
      latest.set(id, job);
  }
  async function refresh() {
    setBusy(true);
    setNotice('');
    try {
      const result = await readApi('/api/engines/releases', engineCatalog);
      setEngines(result.engines);
      setNotice(result.note || '');
    } catch (e) {
      setNotice(message(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  async function install(recipe: EngineRelease, replace?: Runtime) {
    setBusy(true);
    setNotice('');
    try {
      const receipt = decodeJob(
        await api('/api/engines/install', {
          recipe_id: recipe.id,
          ...(replace ? { replace_engine_id: replace.id } : {}),
        }),
      );
      setSubmitted((old) => ({ ...old, [recipe.id]: receipt }));
      installQueued?.(recipe.id, receipt);
    } catch (e) {
      setNotice(message(e));
    } finally {
      setBusy(false);
    }
  }
  const installed = (recipe: EngineRelease) =>
    runtimes.some((r) => r.managed?.recipe_id === recipe.id) ||
    latest.get(recipe.id)?.state === 'SUCCEEDED';
  const renderBuild = (recipe: EngineRelease) => {
    const present = installed(recipe);
    const family = installedFamily(recipe, runtimes);
    const update =
      !present && family.length === 1 && isStableUpdate(recipe, family[0]);
    const blocked = !present && family.length > 0 && !update;
    const attempt = latest.get(recipe.id);
    const active =
      attempt && ['QUEUED', 'RUNNING', 'STOPPING'].includes(attempt.state);
    const failed = !present && attempt?.state === 'FAILED';
    return (
      <div className="engine-build" key={recipe.id}>
        <div>
          <p>
            {recipe.stable_version ?? recipe.version} ·{' '}
            {recipe.backend.toUpperCase()}
          </p>
          {recipe.stable_version &&
            recipe.stable_version !== recipe.version && (
              <p className="muted">Build {recipe.version}</p>
            )}
          <p className="muted">{recipe.requirements}</p>
          {update && (
            <p className="muted">
              Updates this engine and its runtimes. Stop any affected
              deployments first.
            </p>
          )}
          {blocked && (
            <p className="muted">
              This build cannot replace the installed engine.
            </p>
          )}
          {failed && (
            <p role="status" className="break-words text-sm">
              Installation failed. {attempt.error || 'See Events for details.'}
            </p>
          )}
        </div>
        <Button
          variant="outline"
          type="button"
          disabled={busy || present || active || blocked}
          onClick={() => void install(recipe, update ? family[0] : undefined)}
        >
          {present
            ? 'Installed'
            : active
              ? attempt.state === 'QUEUED'
                ? 'Queued — see Events'
                : 'Installing — see Events'
              : failed
                ? 'Retry install'
                : update
                  ? 'Install update'
                  : 'Install'}
        </Button>
      </div>
    );
  };
  const initialSource = initialRecipe
    ? runtimes.find((r) => r.managed?.recipe_id === initialRecipe)?.managed
        ?.source
    : undefined;
  const selectedEngine = engines.find((engine) =>
    selected === undefined && initialRecipe
      ? engine.id === initialSource ||
        engine.releases.some((recipe) => recipe.id === initialRecipe)
      : engine.id === selected,
  );
  if (cards) {
    const visible = engines.filter((engine) =>
      [
        engine.name,
        engine.description,
        ...engine.releases.map((release) => release.backend),
      ]
        .join(' ')
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    );
    return (
      <section aria-label="Install engines">
        <h2 id={headingId} className="mb-2">
          Discover engines
        </h2>
        <p className="mb-3 text-sm text-muted-foreground">
          Discover the latest stable releases. Updates replace the installed
          build and keep its runtime assignments.
        </p>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Input
            type="search"
            className="w-full max-w-xs"
            aria-label="Search available engines"
            placeholder="Search engines…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void refresh()}
          >
            {busy ? 'Working…' : 'Check for updates'}
          </Button>
        </div>
        {notice && !selectedEngine && (
          <p role="status" className="mb-2 text-sm">
            {notice}
          </p>
        )}
        {!visible.length && !busy && (
          <p className="rounded-lg border p-4 text-sm text-muted-foreground">
            {search.trim()
              ? 'No matching engines'
              : 'No downloadable engines available'}
          </p>
        )}
        <PagedCardGrid className="catalog-grid" filterKey={search}>
          {visible.map((engine) => {
            const available = engine.releases.filter(
              (recipe) => !installed(recipe),
            ).length;
            return (
              <article
                className="discover-result"
                key={engine.id}
                data-make-room-item={engine.id}
                aria-label={engine.name + ' download'}
              >
                <div className="model-tile-heading discover-result-heading">
                  <EngineGlyph identity={`${engine.id} ${engine.name}`} />
                  <div className="model-tile-identity">
                    <p className="model-tile-source text-xs">Latest stable</p>
                    <h3 className="model-tile-title">{engine.name}</h3>
                  </div>
                </div>
                <p className="break-words text-sm text-muted-foreground">
                  {engine.description}
                </p>
                {engine.note && (
                  <p className="break-words text-xs text-muted-foreground">
                    {engine.note}
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {[
                    ...new Set(
                      engine.releases.map((release) => release.backend),
                    ),
                  ].map((backend) => (
                    <InfoChip key={backend}>{backend}</InfoChip>
                  ))}
                </div>
                <div className="discover-result-footer flex-wrap">
                  <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Boxes aria-hidden="true" className="size-3.5" />
                    {available} available
                  </span>
                  <Button
                    className="ml-auto"
                    variant="outline"
                    aria-label={'View builds for ' + engine.name}
                    onClick={(event) => {
                      opener.current = event.currentTarget;
                      setSelected(engine.id);
                    }}
                  >
                    View builds
                  </Button>
                </div>
              </article>
            );
          })}
        </PagedCardGrid>
        {actions && (
          <details className="mt-5">
            <summary>Advanced install options</summary>
            <div className="mt-2 flex flex-wrap gap-2">{actions}</div>
          </details>
        )}
        <Drawer
          open={Boolean(selectedEngine)}
          onOpenChange={(open) => {
            if (!open) setSelected(null);
          }}
          onOpenChangeComplete={(open) => {
            if (!open) opener.current?.focus();
          }}
          swipeDirection={mobile ? 'down' : 'right'}
        >
          <DrawerContent>
            <DrawerHeader className="relative pr-12">
              <DrawerClose
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="absolute right-3 top-3"
                    aria-label="Close builds"
                  />
                }
              >
                <X aria-hidden="true" />
              </DrawerClose>
              <DrawerTitle>{selectedEngine?.name} builds</DrawerTitle>
              <DrawerDescription>
                Choose a backend for the latest stable release. Existing
                deployments keep their engine and runtime settings.
              </DrawerDescription>
            </DrawerHeader>
            <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4">
              {notice && (
                <p role="status" className="break-words text-sm">
                  {notice}
                </p>
              )}
              {selectedEngine && selectedEngine.releases.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  No builds available.
                </p>
              )}
              {selectedEngine?.releases.map(renderBuild)}
            </div>
          </DrawerContent>
        </Drawer>
      </section>
    );
  }
  return (
    <section aria-label="Install engines">
      <div className="section-heading">
        <h2 id={headingId} tabIndex={headingId ? -1 : undefined}>
          Install an engine
        </h2>
        <div className="actions">
          {actions}
          <Button
            variant="outline"
            type="button"
            disabled={busy}
            onClick={refresh}
          >
            {busy ? 'Working…' : 'Check for updates'}
          </Button>
        </div>
      </div>
      <p className="muted">
        Updates check for the latest stable release and keep the runtimes that
        already use the engine.
      </p>
      {notice && <p role="status">{notice}</p>}
      <div className="engine-list">
        {engines.map((engine) => (
          <section className="engine-row" key={engine.id}>
            <div>
              <h3>
                {engine.name}
                {recommended === engine.id ? ' · Recommended' : ''}
              </h3>
              <p>{engine.description}</p>
              {engine.note && <p>{engine.note}</p>}
            </div>
            <div className="engine-builds">
              {engine.releases.map(renderBuild)}
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
