import { MakeRoom } from './components/make-room';
import { ModelFormatChip } from '@/components/model-format-chip';
import { useState } from 'react';
import { ArrowLeft, Plus } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { InfoChip } from '@/components/label-patterns';
import { Input } from '@/components/ui/input';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useConfirmation } from '@/hooks/use-confirmation';
import { EngineGlyph } from '@/components/engine-glyph';
import {
  EngineRuntimeCards,
  EngineStat,
} from '@/components/engine-runtime-cards';
import { EngineCatalog } from './EngineCatalog';
import { go } from './navigation';
import { api, Empty, Menu, message, Tabs, type Registry } from './ui';
import type { AppStatus, DeploymentActions, Job, Runtime } from './types';
import './catalog.css';
import './repository-header.css';

const unitsForEngine = (status: AppStatus | null, id: string) =>
  (status?.serving_deployments ?? []).filter((unit) => unit.runtime_id === id);

function engineIdentity(runtime: Runtime) {
  return [runtime.name, runtime.fork_url, runtime.managed?.recipe_id].join(' ');
}

function BuildFacts({ runtime }: { runtime: Runtime }) {
  const build = runtime.version || runtime.commit?.slice(0, 10);
  const formats = runtime.capabilities?.formats ?? runtime.formats ?? [];
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {formats.map((format) => (
        <ModelFormatChip key={format} format={format} />
      ))}
      {runtime.managed?.backend && (
        <InfoChip>{runtime.managed.backend}</InfoChip>
      )}
      {!runtime.managed && runtime.execution_kind && (
        <InfoChip>{runtime.execution_kind}</InfoChip>
      )}
      {build && <span className="text-xs text-muted-foreground">{build}</span>}
    </div>
  );
}

const viewBuild = (id: string) =>
  '#/engines/details?build=' + encodeURIComponent(id);

export function EnginesPage({
  data,
  status,
  statusDelayed,
  view,
  buildId,
  recipeId,
  edit,
  inspect,
  install,
  pull,
  newRuntime,
  engineQueued,
  refresh,
}: {
  data: Registry;
  status: AppStatus | null;
  statusDelayed: boolean;
  view: 'Installed' | 'Discover' | 'Details';
  buildId?: string;
  recipeId?: string;
  edit: DeploymentActions['edit'];
  inspect: (title: string, value: unknown) => void;
  install: () => void;
  pull: () => void;
  newRuntime: (engineId: string) => void;
  engineQueued: (recipeId: string, receipt: Job) => void;
  refresh: () => void;
}) {
  const { confirm, confirmation } = useConfirmation();
  const [notice, setNotice] = useState('');
  const [search, setSearch] = useState('');
  async function removeEngine(runtime: Runtime) {
    if (
      !(await confirm(
        `Remove ${runtime.name} and its installed files? Referenced engines cannot be removed.`,
      ))
    )
      return;
    try {
      await api(
        `/api/registry/runtimes/${encodeURIComponent(runtime.id)}/delete?remove_files=true`,
        {},
      );
      refresh();
      setNotice('Engine removed.');
      if (view === 'Details') go('engines/installed');
    } catch (e) {
      setNotice(message(e));
    }
  }
  const engineActions = (r: Runtime) => (
    <Menu label={'Actions for ' + r.name}>
      <DropdownMenuItem onClick={() => inspect(r.name, r)}>
        Build information
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => edit('runtimes', r)}>
        Edit engine
      </DropdownMenuItem>
      {r.managed ? (
        <DropdownMenuItem
          variant="destructive"
          onClick={() => void removeEngine(r)}
        >
          Remove engine files
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem onClick={() => edit('runtimes', r, true)}>
          Duplicate
        </DropdownMenuItem>
      )}
    </Menu>
  );
  const installs = (
    <>
      <Button variant="outline" onClick={() => edit('runtimes')}>
        <Plus data-icon="inline-start" /> Register existing engine
      </Button>
      <Button variant="outline" onClick={install}>
        Build from source
      </Button>
      <Button variant="outline" onClick={pull}>
        Pull image
      </Button>
    </>
  );

  if (view === 'Details') {
    const runtime = data.runtimes.find((r) => r.id === buildId);
    const units = runtime ? unitsForEngine(status, runtime.id) : [];
    const canCreate =
      runtime?.execution_kind === 'native' &&
      runtime.engine === 'llama.cpp' &&
      runtime.capabilities?.flags?.includes('models-preset');
    return (
      <>
        {confirmation}
        {notice && (
          <p role="status" className="mb-2">
            {notice}
          </p>
        )}
        <a
          className={buttonVariants({ variant: 'ghost', className: 'mb-3' })}
          href="#/engines/installed"
        >
          <ArrowLeft aria-hidden="true" /> Back to Engines
        </a>
        {!runtime ? (
          <Empty title="Engine build not found" />
        ) : (
          <>
            <header
              aria-labelledby="engine-build-name"
              className="repository-hero installed-hero mb-5"
            >
              <div className="repository-hero-identity">
                <EngineGlyph identity={engineIdentity(runtime)} />
                <div className="repository-hero-name">
                  <p>{runtime.engine}</p>
                  <h2 id="engine-build-name">{runtime.name}</h2>
                </div>
              </div>
              <div className="repository-hero-footer">
                <BuildFacts runtime={runtime} />
                <div className="repository-hero-actions">
                  <a
                    className={buttonVariants({
                      variant: 'outline',
                      size: 'sm',
                    })}
                    href={
                      '#/engines/discover' +
                      (runtime.managed?.recipe_id
                        ? '?recipe=' +
                          encodeURIComponent(runtime.managed.recipe_id)
                        : '')
                    }
                  >
                    View builds
                  </a>
                  {engineActions(runtime)}
                </div>
              </div>
            </header>
            <section aria-labelledby="engine-runtimes">
              <div className="section-heading">
                <h2 id="engine-runtimes">Runtimes</h2>
                {canCreate && (
                  <Button
                    variant="outline"
                    onClick={() => newRuntime(runtime.id)}
                  >
                    <Plus aria-hidden="true" /> New runtime variant
                  </Button>
                )}
              </div>
              <p className="mb-3 text-sm text-muted-foreground">
                Runtime settings apply to the deployments on that runtime. Model
                settings stay on each deployment.
              </p>
              {status ? (
                <EngineRuntimeCards
                  engine={runtime}
                  units={units}
                  delayed={statusDelayed}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  {statusDelayed
                    ? 'Runtime status is unavailable. Retrying…'
                    : 'Loading runtimes…'}
                </p>
              )}
            </section>
          </>
        )}
      </>
    );
  }

  const installed = data.runtimes.filter((runtime) =>
    [runtime.name, runtime.engine, runtime.version, runtime.managed?.backend]
      .join(' ')
      .toLowerCase()
      .includes(search.trim().toLowerCase()),
  );
  return (
    <>
      {confirmation}
      <p className="mb-3 text-sm text-muted-foreground">
        Manage the builds that run your models.
      </p>
      <Tabs
        label="Engine views"
        items={[`Installed (${data.runtimes.length})`, 'Discover']}
        value={
          view === 'Discover'
            ? 'Discover'
            : `Installed (${data.runtimes.length})`
        }
        onChange={(value) => {
          setSearch('');
          go(value === 'Discover' ? 'engines/discover' : 'engines/installed');
        }}
      />
      {view === 'Discover' ? (
        <EngineCatalog
          cards
          headingId="install-engine"
          initialRecipe={recipeId}
          runtimes={data.runtimes}
          jobs={data.jobs}
          installQueued={engineQueued}
          actions={installs}
        />
      ) : (
        <section aria-labelledby="installed-engines">
          <h2 id="installed-engines" className="mb-2">
            Installed engines
          </h2>
          {notice && <p role="status">{notice}</p>}
          <div className="mb-3 flex flex-wrap gap-2">
            <Input
              type="search"
              className="w-full max-w-xs"
              aria-label="Search installed engines"
              placeholder="Search engines…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <a
              className={buttonVariants({ variant: 'outline' })}
              href="#/engines/discover"
            >
              Discover engines
            </a>
          </div>
          <MakeRoom
            className="catalog-grid"
            surface="grid"
            order={installed.map(({ id }) => id)}
          >
            {installed.map((r) => {
              const units = unitsForEngine(status, r.id);
              const members = units.reduce(
                (total, unit) => total + unit.members.length,
                0,
              );
              return (
                <article
                  className="discover-result"
                  key={r.id}
                  data-make-room-item={r.id}
                  aria-label={r.name + ' installed'}
                >
                  <a
                    className="model-tile-heading discover-result-heading"
                    href={viewBuild(r.id)}
                    aria-label={'Open ' + r.name}
                  >
                    <EngineGlyph identity={engineIdentity(r)} />
                    <div className="model-tile-identity">
                      <p className="model-tile-source text-xs">{r.engine}</p>
                      <h3 className="model-tile-title">{r.name}</h3>
                    </div>
                  </a>
                  <BuildFacts runtime={r} />
                  <div className="discover-result-footer flex-wrap">
                    {status && (
                      <div className="discover-result-metrics engine-metrics">
                        <EngineStat
                          label={`${units.length} runtime${units.length === 1 ? '' : 's'}`}
                          metric="runtimes"
                        >
                          {units.length}
                        </EngineStat>
                        <EngineStat
                          label={`${members} deployment${members === 1 ? '' : 's'}`}
                          metric="deployments"
                        >
                          {members}
                        </EngineStat>
                      </div>
                    )}
                    <div className="actions ml-auto">
                      <a
                        className={buttonVariants({ variant: 'outline' })}
                        aria-label={'Details for ' + r.name}
                        href={viewBuild(r.id)}
                      >
                        Details
                      </a>
                      {engineActions(r)}
                    </div>
                  </div>
                </article>
              );
            })}
          </MakeRoom>
          {!installed.length && (
            <Empty
              title={
                search.trim() ? 'No matching engines' : 'No engines installed'
              }
            />
          )}
        </section>
      )}
    </>
  );
}
