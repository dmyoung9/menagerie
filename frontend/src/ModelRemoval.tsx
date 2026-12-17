import { useState } from 'react';
import { toast } from 'sonner';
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
import { Checkbox } from '@/components/ui/checkbox';
import { bytes } from '@/lib/formatters';
import { message, readApi } from '@/ui';
import * as d from './decode';
import type { Artifact } from './types';

const reviewShape = d.object({
  token: d.string,
  blockers: d.array(d.string),
  deployments: d.array(d.object({ id: d.string, name: d.string })),
  files: d.optional(
    d.nullable(
      d.object({
        bytes: d.number,
        token: d.string,
        remove: d.optional(d.array(d.string)),
        keep: d.optional(d.array(d.string)),
      }),
    ),
  ),
  files_reason: d.optional(d.string),
});
type Review = ReturnType<typeof reviewShape>;

export function ModelRemoval({
  model,
  removed,
}: {
  model: Artifact;
  removed: () => void;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [removeFiles, setRemoveFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const endpoint = `/api/models/${encodeURIComponent(model.id)}/library-removal`;

  async function openReview() {
    setBusy(true);
    setError('');
    try {
      const value = await readApi(endpoint, reviewShape);
      setRemoveFiles(Boolean(value.files));
      setReview(value);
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
    const query = new URLSearchParams({ token: review.token });
    if (removeFiles && review.files)
      query.set('file_token', review.files.token);
    try {
      const result = await readApi(
        endpoint + '?' + query.toString(),
        d.object({
          disk_files_preserved: d.boolean,
          removed_bytes: d.optional(d.number),
        }),
        {},
      );
      toast.success('Model removed', {
        description: result.disk_files_preserved
          ? model.storage_missing?.length
            ? undefined
            : 'Downloaded files were kept.'
          : result.removed_bytes
            ? `Freed ${bytes(result.removed_bytes)}.`
            : 'No disk space was freed. Shared files may still be in use.',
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
        variant="destructive"
        disabled={busy}
        onClick={() => void openReview()}
      >
        {busy && !review ? 'Checking…' : 'Remove model'}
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
            <AlertDialogTitle>Remove this model?</AlertDialogTitle>
            <AlertDialogDescription>
              Remove “{model.name}” from the library
              {review?.deployments.length
                ? ' and delete the deployments below.'
                : '.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {!!review?.deployments.length && (
            <ul
              className="max-h-40 overflow-auto rounded-md border divide-y"
              aria-label="Deployments to delete"
            >
              {review.deployments.map((row) => (
                <li
                  key={row.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <span className="min-w-0 break-words">{row.name}</span>
                  <span className="shrink-0 text-muted-foreground">Delete</span>
                </li>
              ))}
            </ul>
          )}
          {review?.files ? (
            <label className="flex items-start gap-3 border-t pt-3 text-sm">
              <Checkbox
                checked={removeFiles}
                onCheckedChange={setRemoveFiles}
                disabled={busy}
                className="mt-0.5"
              />
              <span>
                <strong>Also remove downloaded files</strong>
                <span className="block text-muted-foreground">
                  {review.files.bytes > 0
                    ? `Free ${bytes(review.files.bytes)}. Uncheck to keep the files.`
                    : 'Remove this download. Shared copies may still use the same disk space.'}
                </span>
                {Boolean(review.files.remove?.length) && (
                  <span className="block break-all text-muted-foreground">
                    Also removes: {review.files.remove?.join(', ')}
                  </span>
                )}
                {Boolean(review.files.keep?.length) && (
                  <span className="block break-all text-muted-foreground">
                    Stays on disk: {review.files.keep?.join(', ')}
                  </span>
                )}
              </span>
            </label>
          ) : (
            <p className="border-t pt-3 text-sm text-muted-foreground">
              {review?.files_reason || 'Downloaded files will stay in place.'}
            </p>
          )}
          <p className="rounded-md bg-muted p-3 text-sm">
            Shared runtimes, other models, and history stay in place.
          </p>
          {!!review?.blockers.length && (
            <ul role="alert" className="text-sm">
              {review.blockers.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          )}
          {error && (
            <p role="alert" className="text-sm">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={busy || Boolean(review?.blockers.length)}
              onClick={() => void submit()}
            >
              {busy
                ? 'Removing…'
                : removeFiles && review?.files
                  ? 'Remove model and files'
                  : review?.deployments.length
                    ? 'Remove model and deployments'
                    : model.storage_missing?.length
                      ? 'Remove from library'
                      : 'Remove model, keep files'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
