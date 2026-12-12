import { Button } from '@/components/ui/button';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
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
}: {
  runtimes: Runtime[];
  jobs: Job[];
  recommended?: string;
  actions?: ReactNode;
  headingId?: string;
  installQueued?: (recipeId: string, receipt: Job) => void;
}) {
  const [engines, setEngines] = useState<EngineCatalogEntry[]>([]),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [submitted, setSubmitted] = useState<Record<string, Job>>({});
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
              {engine.releases.map((recipe) => {
                const installed = runtimes.some(
                  (r) => r.managed?.recipe_id === recipe.id,
                );
                const attempt = latest.get(recipe.id);
                const active =
                  attempt &&
                  ['QUEUED', 'RUNNING', 'STOPPING'].includes(attempt.state);
                const failed = !installed && attempt?.state === 'FAILED';
                return (
                  <div className="engine-build" key={recipe.id}>
                    <div>
                      <p>
                        {recipe.version} · {recipe.backend.toUpperCase()}
                      </p>
                      <p className="muted">{recipe.requirements}</p>
                      {failed && (
                        <p role="status" className="break-words text-sm">
                          Installation failed.{' '}
                          {attempt.error || 'See Events for details.'}
                        </p>
                      )}
                    </div>
                    <Button
                      variant="outline"
                      type="button"
                      disabled={busy || installed || active}
                      onClick={() => install(recipe)}
                    >
                      {installed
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
              })}
            </div>
          </section>
        ))}
      </div>
    </section>
  );
}
