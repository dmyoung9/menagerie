import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useConfirmation } from '@/hooks/use-confirmation';
import { bytes } from '@/lib/formatters';
import { api, message, readApi } from '@/ui';
import * as d from './decode';
import type { Artifact } from './types';

const plan = d.object({
  available: d.boolean,
  reason: d.optional(d.string),
  plan: d.optional(
    d.object({
      bytes: d.number,
      deployments: d.array(d.string),
      token: d.string,
    }),
  ),
});
const removal = d.object({
  removed: d.number,
  bytes: d.number,
  skipped: d.number,
});

export function ModelStorageActions({
  model,
  refresh,
  restoreLabel = 'Re-download model files',
}: {
  model: Artifact;
  refresh: () => void;
  restoreLabel?: string;
}) {
  const { confirm, confirmation } = useConfirmation();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const missing = Boolean(model.storage_missing?.length);
  const root = '/api/models/' + encodeURIComponent(model.id) + '/storage';
  async function act() {
    setBusy(true);
    setNotice('');
    setError('');
    try {
      if (missing) {
        await api(root + '/restore', {});
        setNotice('Re-download queued. Follow its progress in Downloads.');
      } else {
        const result = await readApi(root + '/removal', plan);
        if (!result.available || !result.plan) {
          setError(
            result.reason ?? 'This model’s downloaded files cannot be removed.',
          );
          return;
        }
        const review = result.plan;
        const dependencies = review.deployments.length
          ? ' Re-download before using: ' + review.deployments.join(', ') + '.'
          : '';
        if (
          !(await confirm(
            `Remove ${bytes(review.bytes)} of downloaded weights for “${model.name}”? The model, companion files, and deployment settings will stay in Menagerie.${dependencies}`,
            'Remove downloaded files',
          ))
        )
          return;
        const outcome = await readApi(
          root + '/remove?token=' + encodeURIComponent(review.token),
          removal,
          {},
        );
        setNotice(
          `Removed ${bytes(outcome.bytes)} of downloaded files.${outcome.skipped ? ' Some files changed and were left in place.' : ''}`,
        );
      }
      refresh();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  if (model.source !== 'huggingface' && !missing) return null;
  return (
    <div className="space-y-2">
      {confirmation}
      {missing && (
        <p className="muted">
          Model files aren’t installed. Saved settings are unchanged.
        </p>
      )}
      <Button
        type="button"
        variant={missing ? 'default' : 'outline'}
        disabled={busy}
        onClick={() => void act()}
      >
        {busy ? 'Working…' : missing ? restoreLabel : 'Review file removal'}
      </Button>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
