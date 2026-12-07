import { ModelStorageActions } from './ModelStorageActions';
import type { Artifact } from './types';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import * as d from '@/decode';
import { bytes } from '@/lib/formatters';
import { message, readApi } from '@/ui';
import { useConfirmation } from '@/hooks/use-confirmation';

const summary = d.object({
  named_library: d.optional(d.nullable(d.string)),
  categories: d.array(
    d.object({ id: d.string, bytes: d.number, complete: d.boolean }),
  ),
  volume: d.object({
    total_bytes: d.nullable(d.number),
    free_bytes: d.nullable(d.number),
  }),
});

const cleanupPlan = d.object({
  supported: d.boolean,
  count: d.number,
  bytes: d.number,
  token: d.string,
});
const cleanupResult = d.object({
  removed: d.number,
  bytes: d.number,
  skipped: d.number,
});

const labels: Record<string, string> = {
  models: 'Model files and companions',
  engines: 'Engine files',
  cache: 'Cache',
  partial_downloads: 'Partial model downloads',
};

export function StoragePage({
  models = [],
  modelsChanged,
}: {
  models?: Artifact[];
  modelsChanged?: () => void;
}) {
  const [data, setData] = useState<ReturnType<typeof summary> | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const { confirm, confirmation } = useConfirmation();
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanup, setCleanup] = useState('');
  const [cleanupError, setCleanupError] = useState('');
  async function clearPartials() {
    setCleanupBusy(true);
    setCleanup('');
    setCleanupError('');
    try {
      const plan = await readApi('/api/storage/partial-downloads', cleanupPlan);
      if (!plan.supported) {
        setCleanup('Partial download cleanup is unavailable on this host.');
        return;
      }
      if (!plan.count) {
        setCleanup('No partial downloads older than 24 hours to clear.');
        return;
      }
      if (
        !(await confirm(
          `Clear ${plan.count} partial download${plan.count === 1 ? '' : 's'} older than 24 hours (${bytes(plan.bytes)})? If you retry, those bytes will download again. Installed files and settings will stay in place.`,
          'Clear partial downloads',
        ))
      )
        return;
      const outcome = await readApi(
        '/api/storage/partial-downloads/clear?token=' +
          encodeURIComponent(plan.token),
        cleanupResult,
        {},
      );
      setCleanup(
        `Cleared ${outcome.removed} partial download${outcome.removed === 1 ? '' : 's'} (${bytes(outcome.bytes)}).${outcome.skipped ? ` Skipped ${outcome.skipped} busy or changed files.` : ''}`,
      );
      await load();
    } catch (err) {
      setCleanupError(message(err));
    } finally {
      setCleanupBusy(false);
    }
  }
  const load = useCallback(async () => {
    const run = ++seq.current;
    setBusy(true);
    setError('');
    try {
      const next = await readApi('/api/storage', summary);
      if (seq.current === run) setData(next);
    } catch (err) {
      if (seq.current === run) setError(message(err));
    } finally {
      if (seq.current === run) setBusy(false);
    }
  }, []);
  const invalidate = useCallback(() => {
    seq.current++;
  }, []);
  useEffect(() => {
    void load();
    return invalidate;
  }, [invalidate, load]);
  return (
    <Card className="max-w-3xl">
      {confirmation}
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Menagerie storage</CardTitle>
          <Button variant="outline" disabled={busy} onClick={() => void load()}>
            {busy ? 'Checking storage…' : 'Refresh storage'}
          </Button>
        </div>
        <p className="muted">
          Files in Menagerie’s storage folders. Models you registered from other
          locations aren’t included.
        </p>
      </CardHeader>
      <CardContent aria-busy={busy}>
        {error && <p role="alert">Couldn’t check storage: {error}</p>}
        {busy && !data && <Skeleton className="h-40" />}
        {data && (
          <>
            <p className="mb-4">
              <strong>{bytes(data.volume.free_bytes)}</strong> free on the
              storage drive ({bytes(data.volume.total_bytes)} total)
            </p>
            <dl className="divide-y divide-border">
              {data.categories.map((row) => (
                <div key={row.id} className="flex justify-between gap-4 py-3">
                  <dt>{labels[row.id] ?? row.id}</dt>
                  <dd className="text-right tabular-nums">
                    {row.complete ? '' : 'At least '}
                    {bytes(row.bytes)}
                  </dd>
                </div>
              ))}
            </dl>
            {data.named_library && (
              <p className="muted mt-4">
                Browse downloaded models by their original names in the{' '}
                <code>{data.named_library}</code> folder inside Menagerie
                storage. These entries don’t use a second copy of the weights.
              </p>
            )}
            <p className="muted mt-4">
              File sizes aren’t estimates of how much deletion would reclaim.
              Partial downloads may be usable when you retry.
            </p>
            <div className="mt-4 space-y-2">
              <Button
                variant="outline"
                disabled={busy || cleanupBusy}
                onClick={() => void clearPartials()}
              >
                {cleanupBusy
                  ? 'Checking partial downloads…'
                  : 'Review old partial downloads'}
              </Button>
              {cleanup && <p role="status">{cleanup}</p>}
              {cleanupError && <p role="alert">{cleanupError}</p>}
            </div>
            {models.some(
              (model) =>
                model.source === 'huggingface' &&
                !model.storage_missing?.length,
            ) && (
              <details className="mt-4 rounded-md border p-3">
                <summary className="cursor-pointer font-medium">
                  Free space without removing models
                </summary>
                <p className="muted mt-2">
                  Keep deployment settings and re-download the files when you
                  need them again.
                </p>
                <ul className="mt-2 divide-y">
                  {models
                    .filter(
                      (model) =>
                        model.source === 'huggingface' &&
                        !model.storage_missing?.length,
                    )
                    .map((model) => (
                      <li key={model.id} className="space-y-2 py-3">
                        <a href={`#/models/installed/${model.id}`}>
                          {model.name}
                        </a>
                        <ModelStorageActions
                          model={model}
                          refresh={() => {
                            void load();
                            modelsChanged?.();
                          }}
                        />
                      </li>
                    ))}
                </ul>
              </details>
            )}
            <p className="mt-3">
              <a href="#/settings/engines">Manage installed engines</a>
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
