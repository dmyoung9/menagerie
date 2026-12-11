import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { bytes } from '@/lib/formatters';
import type { Artifact } from './types';
import {
  installedModelUpdateKey,
  type Result,
  type useInstalledModelUpdates,
} from '@/hooks/use-installed-model-updates';

const labels: Record<Result['status'], string> = {
  up_to_date: 'Up to date',
  pinned: 'Pinned revision',
  available: 'Update available',
  review_required: 'Needs review',
  could_not_check: 'Could not check',
};
const fileLabels: Record<Result['files'][number]['status'], string> = {
  unchanged: 'Unchanged',
  changed: 'Changed',
  missing: 'Missing upstream',
  unverified: 'Could not compare',
};

export function InstalledModelUpdateResults({
  models,
  updates,
  showName = false,
}: {
  models: Artifact[];
  updates: ReturnType<typeof useInstalledModelUpdates>;
  showName?: boolean;
}) {
  const rows = models.flatMap((model) => {
    const result = updates.results[installedModelUpdateKey(model)];
    return result ? [{ model, result }] : [];
  });
  if (!rows.length) return null;
  return (
    <section
      className="mb-4 rounded-lg border bg-card px-4 py-3"
      aria-label="Model update results"
    >
      <ul className="divide-y" aria-live="polite">
        {rows.map(({ model, result }) => (
          <li
            key={model.id}
            className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                {showName && (
                  <span className="break-all font-medium">
                    {model.name}
                    {model.quantization ? ` · ${model.quantization}` : ''}
                  </span>
                )}
                <Badge
                  variant={
                    result.status === 'available' ? 'default' : 'secondary'
                  }
                >
                  {labels[result.status]}
                </Badge>
              </div>
              {result.reason && (
                <p className="mt-1 text-sm text-muted-foreground">
                  {result.reason}
                </p>
              )}
            </div>
            {result.status === 'pinned' ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={updates.busy}
                onClick={() => void updates.check([model], true)}
              >
                Compare with main once
              </Button>
            ) : (
              (result.status === 'available' ||
                result.status === 'review_required' ||
                (result.status === 'could_not_check' &&
                  result.files.length > 0)) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => updates.setReview({ model, result })}
                >
                  Review update
                </Button>
              )
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function InstalledModelUpdateReview({
  updates,
}: {
  updates: ReturnType<typeof useInstalledModelUpdates>;
}) {
  const mobile = useIsMobile();
  const value = updates.review;
  const result = value?.result;
  return (
    <Sheet
      open={Boolean(value)}
      onOpenChange={(open) => !open && updates.setReview(null)}
    >
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        className="max-h-[90dvh] overflow-y-auto text-sm sm:!max-w-lg"
      >
        <SheetHeader className="pr-12">
          <SheetTitle>Review model update</SheetTitle>
          <SheetDescription>
            {value?.model.name}. This review does not download files or change
            deployments.
          </SheetDescription>
        </SheetHeader>
        {result && (
          <div className="space-y-4 px-4 pb-6">
            <dl className="grid gap-2 rounded-lg border p-3">
              <div>
                <dt className="text-muted-foreground">Installed revision</dt>
                <dd className="break-all font-mono">
                  {result.installed_revision}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">
                  Upstream revision ({result.ref})
                </dt>
                <dd className="break-all font-mono">
                  {result.upstream_revision}
                </dd>
              </div>
            </dl>
            {result.reason && <p>{result.reason}</p>}
            {result.reuse_bytes !== null && (
              <p>
                Can reuse {bytes(result.reuse_bytes)} of verified local files.
              </p>
            )}
            {result.download_bytes !== null && result.reuse_bytes !== null && (
              <p>Estimated download: {bytes(result.download_bytes)}.</p>
            )}
            <ul
              className="divide-y rounded-lg border"
              aria-label="Files in this variant"
            >
              {result.files.map((file) => (
                <li key={file.name} className="space-y-1 px-3 py-2">
                  <p className="break-all font-mono text-xs">{file.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {fileLabels[file.status]}
                    {file.size_bytes === null
                      ? ''
                      : ` · ${bytes(file.size_bytes)}`}
                  </p>
                </li>
              ))}
            </ul>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
