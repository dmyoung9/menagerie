import { ArrowUpRight, PackageCheck, PackagePlus } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useSidebar } from '@/components/ui/sidebar';
import { updateStatusLabel } from '@/lib/app-update-labels';
import type { AppStatus } from './types';

const updatesHref = '#/settings/updates';
type Props = { status: AppStatus | null };

function candidate(status: Props['status']) {
  return status?.app_update === 'update_available'
    ? status.app_update_release
    : null;
}

export function AppUpdateFooter({ status }: Props) {
  const { setOpenMobile } = useSidebar();
  const release = candidate(status);
  const label = updateStatusLabel[status?.app_update ?? 'not_checked'];
  const Icon = release ? PackagePlus : PackageCheck;

  return (
    <a
      href={updatesHref}
      onClick={() => setOpenMobile(false)}
      aria-label={
        release
          ? `App updates · ${label} · ${release.version}`
          : `App updates · ${label}`
      }
      className={
        release
          ? 'flex min-h-11 min-w-0 items-center gap-2 rounded-md border border-primary/25 bg-primary/10 px-2 py-1.5 text-foreground transition-colors hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-ring'
          : 'flex min-h-10 min-w-0 items-center gap-2 rounded-md px-2 py-1 text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-2 focus-visible:outline-ring'
      }
    >
      <Icon
        aria-hidden="true"
        className={release ? 'size-4 shrink-0 text-primary' : 'size-4 shrink-0'}
      />
      <span className="grid min-w-0">
        <span className="truncate text-sm font-medium" title={release?.version}>
          {release ? release.version : 'App updates'}
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {label}
          {release?.prerelease ? ' · Preview' : ''}
        </span>
      </span>
    </a>
  );
}

export function AppUpdateOverview({ status }: Props) {
  const release = candidate(status);
  if (!status || !release) return null;

  return (
    <Card
      role="region"
      aria-label="App update available"
      className="mb-5 min-w-0 gap-0 ring-primary/25 bg-gradient-to-br from-primary/10 via-card to-card p-0"
    >
      <CardContent className="flex min-w-0 flex-col items-start gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
        <div className="min-w-0 space-y-1.5">
          <p className="flex items-center gap-2 text-sm font-medium text-primary">
            <PackagePlus aria-hidden="true" className="size-4 shrink-0" />
            Update available
          </p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="min-w-0 text-xl font-semibold break-all">
              {release.version}
            </h2>
            {release.prerelease && <Badge variant="outline">Preview</Badge>}
          </div>
          <p className="text-sm text-muted-foreground">
            Running Menagerie {status.version}. Review the release before
            updating.
          </p>
        </div>
        <a className={buttonVariants()} href={updatesHref}>
          Review update{' '}
          <ArrowUpRight aria-hidden="true" data-icon="inline-end" />
        </a>
      </CardContent>
    </Card>
  );
}
