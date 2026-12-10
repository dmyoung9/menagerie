import { useEffect, useState, type ReactNode } from 'react';
import {
  Check,
  Clock3,
  Download,
  Info,
  RotateCw,
  TriangleAlert,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { appUpdates } from './contracts';
import { api, date, message, waitForToken } from './ui';
import type { AppUpdateSnapshot } from './types';
import { updateStatusLabel } from '@/lib/app-update-labels';

const methods = {
  'managed-linux': 'Managed Linux install',
  'native-windows': 'Windows desktop install',
  container: 'Container (externally managed)',
  unmanaged: 'Externally managed or development build',
} as const;

const statusIcon = {
  update_available: Download,
  up_to_date: Check,
  not_checked: Clock3,
  unsupported: Info,
  check_failed: TriangleAlert,
} as const;

export function AppUpdates({
  action,
}: {
  action?: (data: AppUpdateSnapshot) => ReactNode;
}) {
  const [data, setData] = useState<AppUpdateSnapshot | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [cooldown, setCooldown] = useState(false);
  const checking = data?.checking ?? false;
  const retryAt = data?.retry_at;
  const StatusIcon = checking
    ? RotateCw
    : statusIcon[data?.status ?? 'not_checked'];
  useEffect(() => {
    if (!retryAt || retryAt <= Date.now() / 1000) return;
    const id = window.setTimeout(
      () => {
        setCooldown(false);
      },
      Math.max(0, retryAt * 1000 - Date.now()),
    );
    return () => window.clearTimeout(id);
  }, [retryAt]);

  useEffect(() => {
    if (saving) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    async function inspect() {
      try {
        const result = appUpdates(
          await api('/api/app-updates', undefined, controller.signal),
        );
        if (controller.signal.aborted) return;
        setData(result);
        setError('');
        setCooldown((result.retry_at ?? 0) > Date.now() / 1000);
        pending = result.checking;
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(message(e));
      }
      if (pending) timer = window.setTimeout(() => void inspect(), 800);
    }
    void inspect();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [reload, saving]);

  async function change(path: string, body: unknown) {
    setSaving(true);
    setError('');
    try {
      await waitForToken();
      const result = appUpdates(await api('/api/app-updates/' + path, body));
      setData(result);
      setCooldown((result.retry_at ?? 0) > Date.now() / 1000);
    } catch (e) {
      setError(message(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section
      aria-labelledby="app-updates-title"
      className="mb-5 grid max-w-3xl gap-4"
    >
      <header>
        <h2
          id="app-updates-title"
          className="text-xl font-semibold tracking-tight"
        >
          App updates
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Check for new Menagerie releases. Checking does not download or
          install anything.
        </p>
      </header>
      {!data && !error && <p role="status">Loading update settings…</p>}
      {data && (
        <>
          <Card>
            <CardContent className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 gap-3">
                  <div
                    className={
                      data.status === 'update_available'
                        ? 'flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary'
                        : 'flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground'
                    }
                  >
                    <StatusIcon className="size-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <p role="status" className="text-base font-medium">
                      {checking
                        ? 'Checking for updates…'
                        : updateStatusLabel[data.status]}
                      {data.status === 'check_failed' &&
                        data.last_success_at !== null && (
                          <span className="block text-sm font-normal text-muted-foreground">
                            Showing the last successful result
                          </span>
                        )}
                    </p>
                    {data.latest && (
                      <dl className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                        <dt className="text-muted-foreground">
                          {data.latest.asset
                            ? 'Latest compatible version'
                            : 'Latest published version'}
                        </dt>
                        <dd className="font-medium">{data.latest.version}</dd>
                        {data.latest.prerelease && (
                          <dd>
                            <Badge variant="outline">Preview</Badge>
                          </dd>
                        )}
                      </dl>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void change('check', {})}
                    disabled={checking || saving || cooldown}
                  >
                    <RotateCw data-icon="inline-start" />
                    Check now
                  </Button>
                  {data.latest && (
                    <a
                      className={buttonVariants({ variant: 'outline' })}
                      href={data.latest.release_url}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Release notes
                    </a>
                  )}
                </div>
              </div>
              {cooldown && data.retry_at !== null && (
                <p className="text-sm text-muted-foreground">
                  You can check again after {date(data.retry_at)}.
                </p>
              )}
            </CardContent>
          </Card>
          <dl className="grid gap-2 sm:grid-cols-3">
            <div className="min-w-0 rounded-lg border bg-card p-3">
              <dt className="text-sm text-muted-foreground">
                {data.installed.scope === 'server'
                  ? 'Connected server version'
                  : 'Installed version'}
              </dt>
              <dd className="mt-1 break-words text-sm font-medium">
                {data.installed.version}
              </dd>
            </div>
            <div className="min-w-0 rounded-lg border bg-card p-3">
              <dt className="text-sm text-muted-foreground">Install method</dt>
              <dd className="mt-1 break-words text-sm font-medium">
                {methods[data.installed.method]}
              </dd>
            </div>
            <div className="min-w-0 rounded-lg border bg-card p-3">
              <dt className="text-sm text-muted-foreground">
                Last successful check
              </dt>
              <dd className="mt-1 break-words text-sm font-medium">
                {data.last_success_at === null
                  ? 'Never'
                  : date(data.last_success_at)}
              </dd>
            </div>
          </dl>
          {data.installed.scope === 'server' && (
            <p className="text-sm text-muted-foreground">
              This checks the server you opened, not the device you’re using.
              {data.installed.method === 'container'
                ? ' Update the container through Docker, Compose, or Unraid.'
                : ''}
            </p>
          )}
          {action?.(data)}
          <Card>
            <CardHeader>
              <CardTitle className="text-base font-semibold">
                Check preferences
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <label
                    htmlFor="app-update-channel"
                    className="text-sm font-medium"
                  >
                    Release channel
                  </label>
                  <p
                    id="app-update-channel-description"
                    className="text-sm text-muted-foreground"
                  >
                    Stable excludes prereleases.
                  </p>
                </div>
                <NativeSelect
                  className="w-full sm:w-36"
                  id="app-update-channel"
                  aria-describedby="app-update-channel-description"
                  value={data.channel}
                  disabled={saving}
                  onChange={(event) =>
                    void change('preferences', {
                      channel: event.target.value,
                      background: data.background,
                    })
                  }
                >
                  <NativeSelectOption value="stable">Stable</NativeSelectOption>
                  <NativeSelectOption value="preview">
                    Include previews
                  </NativeSelectOption>
                </NativeSelect>
              </div>
              <div className="flex items-center justify-between gap-3 border-t pt-3">
                <div className="min-w-0">
                  <label
                    htmlFor="app-update-automatic"
                    className="text-sm font-medium"
                  >
                    Check automatically
                  </label>
                  <p
                    id="app-update-automatic-description"
                    className="text-sm text-muted-foreground"
                  >
                    About every 6 hours while Menagerie is running. Never
                    installs updates.
                  </p>
                </div>
                <div className="relative h-6 w-10 shrink-0">
                  <input
                    id="app-update-automatic"
                    className="peer absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-full border bg-muted outline-none checked:border-primary checked:bg-primary focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50"
                    type="checkbox"
                    aria-describedby="app-update-automatic-description"
                    checked={data.background}
                    disabled={saving}
                    onChange={(event) =>
                      void change('preferences', {
                        channel: data.channel,
                        background: event.target.checked,
                      })
                    }
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1 top-1 size-4 rounded-full bg-muted-foreground transition-transform peer-checked:translate-x-4 peer-checked:bg-primary-foreground"
                  />
                </div>
              </div>
            </CardContent>
          </Card>
        </>
      )}
      {(error || data?.error) && (
        <Alert variant="destructive">
          <AlertDescription>{error || data?.error}</AlertDescription>
        </Alert>
      )}
      {!data && error && (
        <Button
          className="w-fit"
          type="button"
          variant="outline"
          onClick={() => setReload((value) => value + 1)}
        >
          Retry loading settings
        </Button>
      )}
    </section>
  );
}
