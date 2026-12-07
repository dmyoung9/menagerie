import { UsageBreakdown } from '@/components/usage-breakdown';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import * as d from '@/decode';
import { bytes } from '@/lib/formatters';
import { message, readApi } from '@/ui';
import { useConfirmation } from '@/hooks/use-confirmation';

const summary = d.object({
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

export function StoragePage() {
  const [data, setData] = useState<ReturnType<typeof summary> | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const { confirm, confirmation } = useConfirmation();
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanup, setCleanup] = useState('');
  const [cleanupError, setCleanupError] = useState('');
  const [canClear, setCanClear] = useState(false);
  async function clearPartials() {
    setCleanupBusy(true);
    setCleanup('');
    setCleanupError('');
    try {
      const plan = await readApi('/api/storage/partial-downloads', cleanupPlan);
      if (!plan.supported) {
        setCanClear(false);
        setCleanup('Partial download cleanup is unavailable on this host.');
        return;
      }
      if (!plan.count) {
        setCanClear(false);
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
    setCanClear(false);
    setError('');
    try {
      const next = await readApi('/api/storage', summary);
      if (seq.current !== run) return;
      setData(next);
      // Avoid a second filesystem scan when the inventory already found none.
      if (
        next.categories.some(
          (row) =>
            row.id === 'partial_downloads' && (row.bytes > 0 || !row.complete),
        )
      ) {
        try {
          const plan = await readApi(
            '/api/storage/partial-downloads',
            cleanupPlan,
          );
          if (seq.current === run) {
            setCanClear(plan.supported && plan.count > 0);
            setCleanupError('');
          }
        } catch (err) {
          if (seq.current === run) setCleanupError(message(err));
        }
      }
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
  const rows =
    data?.categories.map((row) => ({
      ...row,
      label: labels[row.id] ?? row.id,
    })) ?? [];
  const total = data?.volume.total_bytes ?? null;
  const free = data?.volume.free_bytes ?? null;
  const measured = rows.reduce((sum, row) => sum + row.bytes, 0);
  const fits =
    total !== null &&
    free !== null &&
    free >= 0 &&
    measured <= total - free &&
    rows.every((row) => row.complete);
  if (fits)
    rows.push(
      {
        id: 'other',
        label: 'Other disk usage',
        bytes: total - free - measured,
        complete: true,
      },
      { id: 'free', label: 'Free space', bytes: free, complete: true },
    );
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
            <UsageBreakdown
              rows={rows}
              total={fits ? total : null}
              label="Storage drive breakdown"
            />
            <div className="mt-4 space-y-2">
              {canClear && (
                <Button
                  variant="outline"
                  disabled={busy || cleanupBusy}
                  onClick={() => void clearPartials()}
                >
                  {cleanupBusy
                    ? 'Checking partial downloads…'
                    : 'Review old partial downloads'}
                </Button>
              )}
              {cleanup && <p role="status">{cleanup}</p>}
              {cleanupError && <p role="alert">{cleanupError}</p>}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
