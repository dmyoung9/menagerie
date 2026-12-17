import { useState } from 'react';
import { toast } from 'sonner';
import { Trash2 } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { bytes } from '@/lib/formatters';
import { message, readApi } from '@/ui';
import * as d from './decode';
import type { Artifact } from './types';

const reviewShape = d.object({
  token: d.string,
  blockers: d.array(d.string),
  deployments: d.array(d.object({ id: d.string, name: d.string })),
  will_stop: d.array(
    d.object({ id: d.string, name: d.string, member_id: d.string }),
  ),
  files: d.array(d.string),
  kept: d.array(d.string),
  external_files: d.optional(d.boolean),
  bytes: d.number,
});
const resultShape = d.object({ removed_bytes: d.number });
type Review = ReturnType<typeof reviewShape>;

export function ModelRemoval({
  model,
  removed,
  storage = false,
  disabled = false,
  iconLabel,
}: {
  model: Pick<Artifact, 'id' | 'name'>;
  removed: () => void;
  storage?: boolean;
  disabled?: boolean;
  iconLabel?: string;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `/api/models/${encodeURIComponent(model.id)}/deletion`;
  async function openReview() {
    setBusy(true);
    setError('');
    try {
      setReview(await readApi(endpoint, reviewShape));
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!review || review.blockers.length || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await readApi(
        endpoint + '?' + new URLSearchParams({ token: review.token }),
        resultShape,
        {},
      );
      toast.success('Model deleted', {
        description: result.removed_bytes
          ? `Freed ${bytes(result.removed_bytes)}.`
          : undefined,
      });
      setReview(null);
      removed();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant={storage ? 'outline' : 'destructive'}
        size={iconLabel ? 'icon-sm' : storage ? 'sm' : 'default'}
        aria-label={iconLabel ?? (storage ? `Delete ${model.name}` : undefined)}
        title={iconLabel}
        disabled={busy || disabled}
        onClick={() => void openReview()}
      >
        {iconLabel ? (
          <Trash2 />
        ) : busy && !review ? (
          'Checking…'
        ) : storage ? (
          'Delete…'
        ) : (
          'Delete model'
        )}
      </Button>
      {!review && error && (
        <p className="text-sm" role="alert">
          {error}
        </p>
      )}
      <AlertDialog
        open={Boolean(review)}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setReview(null);
            setError('');
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete model?</AlertDialogTitle>
            <AlertDialogDescription className="break-all">
              {model.name}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-[45vh] space-y-3 overflow-auto text-sm">
            {!!review?.files.length && (
              <div>
                <h3 className="font-medium">
                  Files to delete
                  {review.bytes > 0 ? ` · ${bytes(review.bytes)}` : ''}
                </h3>
                <ul
                  aria-label="Files to delete"
                  className="break-all text-muted-foreground"
                >
                  {review.files.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </div>
            )}
            {!!review?.deployments.length && (
              <div>
                <h3 className="font-medium">Deployments to delete</h3>
                <ul
                  aria-label="Deployments to delete"
                  className="break-all text-muted-foreground"
                >
                  {review.deployments.map((row) => (
                    <li key={row.id}>{row.name}</li>
                  ))}
                </ul>
              </div>
            )}
            {!!review?.will_stop.length && (
              <p className="text-muted-foreground">
                Stops: {review.will_stop.map((row) => row.name).join(', ')}
              </p>
            )}
            {review?.external_files && (
              <p className="text-muted-foreground">
                Local files aren’t deleted.
              </p>
            )}
            {!!review?.kept.length && (
              <p className="break-all text-muted-foreground">
                Not deleted: {review.kept.join(', ')}
              </p>
            )}
            {!!review?.blockers.length && (
              <ul role="alert">
                {review.blockers.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {error && <p role="alert">{error}</p>}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || Boolean(review?.blockers.length)}
              onClick={() => void submit()}
            >
              {busy ? 'Deleting…' : 'Delete'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
