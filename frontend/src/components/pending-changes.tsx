import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api, readApi, message } from '@/ui';
import {
  applyConfiguration,
  applyLabels,
  type ApplyMode,
} from '@/configuration-apply';
import { useConfirmation } from '@/hooks/use-confirmation';
import * as d from '@/decode';

const statusDecoder = d.object({
  pending: d.boolean,
  affected: d.array(d.string),
  loaded: d.optional(d.boolean),
  inflight: d.optional(d.number),
  op: d.nullable(d.object({ state: d.string, error: d.nullable(d.string) })),
});

/** One compact editor status/action bar for a scheduled or interrupted reload. */
export function PendingChanges({
  deploymentId,
  changed,
  onBusyChange,
  onPendingChange,
  hideApplyActions,
}: {
  deploymentId: string;
  changed: () => void;
  onBusyChange?: (busy: boolean) => void;
  onPendingChange?: (pending: boolean) => void;
  hideApplyActions?: boolean;
}) {
  const [status, setStatus] = useState<ReturnType<typeof statusDecoder> | null>(
    null,
  );
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { confirm, confirmation } = useConfirmation();
  const callbacks = useRef({ changed, onBusyChange, onPendingChange });
  useEffect(() => {
    callbacks.current = { changed, onBusyChange, onPendingChange };
  }, [changed, onBusyChange, onPendingChange]);
  const base = `/api/deployments/${deploymentId}`;
  useEffect(() => {
    let alive = true;
    let wasPending = false;
    const refresh = async () => {
      try {
        const next = await readApi(`${base}/pending`, statusDecoder);
        if (!alive) return;
        setStatus(next);
        callbacks.current.onPendingChange?.(next.pending);
        callbacks.current.onBusyChange?.(
          ['queued', 'applying'].includes(next.op?.state || ''),
        );
        if (wasPending && !next.pending) callbacks.current.changed();
        wasPending = next.pending;
      } catch (e) {
        if (alive) setError(message(e));
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [base]);
  async function action(kind: ApplyMode | 'cancel' | 'discard') {
    setBusy(true);
    setError('');
    try {
      if (kind === 'cancel' || kind === 'discard')
        await api(`${base}/${kind}`, {});
      else await applyConfiguration(deploymentId, kind, confirm);
      setStatus(await readApi(`${base}/pending`, statusDecoder));
      changed();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  if (!status?.pending && !error) return null;
  const queued = status?.op?.state === 'queued';
  const applying = status?.op?.state === 'applying';
  const mode: ApplyMode =
    status?.loaded === false ? 'apply' : status?.inflight ? 'idle' : 'reload';
  const detail = error || status?.op?.error || '';
  const portError = /\bPort \d+ is already occupied\b/.test(detail);
  return (
    <div
      className="grid w-full min-w-0 gap-3 text-start text-sm"
      role="group"
      aria-label="Configuration application"
    >
      {confirmation}
      <div className="space-y-1">
        <p className="font-medium" role="status">
          {queued
            ? `Reload scheduled — waiting for ${status?.inflight ?? 'active'} requests`
            : applying
              ? 'Applying configuration…'
              : status?.pending
                ? 'Configuration not applied'
                : 'Could not check saved changes'}
        </p>
        {portError ? (
          <>
            <p className="text-muted-foreground" role="alert">
              Menagerie couldn’t apply these changes. They’re still saved. Try
              applying them again.
            </p>
            <details className="text-xs text-muted-foreground">
              <summary className="w-fit cursor-pointer">
                Technical details
              </summary>
              <p className="mt-1 break-words whitespace-pre-line">{detail}</p>
            </details>
          </>
        ) : detail ? (
          <p
            className="break-words whitespace-pre-line text-muted-foreground"
            role="alert"
          >
            {detail}
          </p>
        ) : null}
      </div>
      {status?.pending && !applying && (queued || !hideApplyActions) && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {queued ? (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => void action('cancel')}
            >
              Cancel scheduled reload
            </Button>
          ) : (
            <>
              <Button
                type="button"
                disabled={busy}
                onClick={() => void action(mode)}
              >
                {applyLabels[mode]}
              </Button>
              {Boolean(status?.inflight) && (
                <Button
                  type="button"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void action('now')}
                >
                  Apply and Reload Now
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => void action('discard')}
              >
                Discard proposed configuration
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
