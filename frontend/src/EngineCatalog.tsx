import { MakeRoom } from './components/make-room';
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
  async function install(recipe: EngineRelease) {
    setBusy(true);
    setNotice('');
    try {
      const receipt = decodeJob(
        await api('/api/engines/install', { recipe_id: recipe.id }),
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
    const attempt = latest.get(recipe.id);
    const active =
      attempt && ['QUEUED', 'RUNNING', 'STOPPING'].includes(attempt.state);
    const failed = !present && attempt?.state === 'FAILED';
    return (
      <div className="engine-build" key={recipe.id}>
        <div>
          <p>
            {recipe.version} · {recipe.backend.toUpperCase()}
          </p>
          <p className="muted">{recipe.requirements}</p>
          {failed && (
            <p role="status" className="break-words text-sm">
              Installation failed. {attempt.error || 'See Events for details.'}
            </p>
          )}
        </div>
        <Button
          variant="outline"
          type="button"
          disabled={busy || present || active}
          onClick={() => void install(recipe)}
        >
          {present
            ? 'Installed'
            : active
              ? attempt.state === 'QUEUED'
                ? 'Queued — see Events'
                : 'Installing — see Events'
              : failed
                ? 'Retry install'
                : 'Install'}
        </Button>
      </div>
    );
  };
  const selectedEngine = engines.find((engine) =>
    selected === undefined && initialRecipe
      ? engine.releases.some((recipe) => recipe.id === initialRecipe)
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
          Install builds side by side. Existing deployments keep using their
          current build.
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
        <MakeRoom
          className="catalog-grid"
          surface="grid"
          order={visible.map(({ id }) => id)}
        >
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
                    <p className="model-tile-source text-xs">
                      Managed releases
                    </p>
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
        </MakeRoom>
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
                Select a build and backend. Installing it does not switch any
                deployments.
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
        Updates install alongside existing versions. Choose the new version in
        your pool when ready.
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
