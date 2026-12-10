import { useEffect, useState, type ReactNode } from 'react';
import { RotateCw } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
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
    <Card className="mb-5 max-w-3xl">
      <CardHeader>
        <CardTitle>App updates</CardTitle>
        <CardDescription>
          Check published Menagerie versions. Checking does not download or
          install anything.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {!data && !error && <p role="status">Loading update settings…</p>}
        {data && (
          <>
            <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground text-sm">
                  {data.installed.scope === 'server'
                    ? 'Connected server version'
                    : 'Installed version'}
                </dt>
                <dd className="font-medium">{data.installed.version}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-sm">
                  Install method
                </dt>
                <dd>{methods[data.installed.method]}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-sm">
                  Last successful check
                </dt>
                <dd>
                  {data.last_success_at === null
                    ? 'Never'
                    : date(data.last_success_at)}
                </dd>
              </div>
              {data.latest && (
                <div>
                  <dt className="text-muted-foreground text-sm">
                    {data.latest.asset
                      ? 'Latest compatible version'
                      : 'Latest published version'}
                  </dt>
                  <dd>{data.latest.version}</dd>
                </div>
              )}
            </dl>
            {data.installed.scope === 'server' && (
              <p className="text-muted-foreground text-sm">
                This checks the server you opened, not the device you’re using.
                {data.installed.method === 'container'
                  ? ' Update the container through Docker, Compose, or Unraid.'
                  : ''}
              </p>
            )}
            <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
              <label className="grid gap-1 text-sm">
                Release channel
                <NativeSelect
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
              </label>
              <label className="flex items-center gap-2 py-2 text-sm">
                <Input
                  className="size-4"
                  type="checkbox"
                  checked={data.background}
                  disabled={saving}
                  onChange={(event) =>
                    void change('preferences', {
                      channel: data.channel,
                      background: event.target.checked,
                    })
                  }
                />
                Check automatically
              </label>
            </div>
            <p role="status">
              {checking
                ? 'Checking for updates…'
                : updateStatusLabel[data.status]}
              {data.status === 'check_failed' && data.last_success_at !== null
                ? ' · Showing the last successful result'
                : ''}
            </p>
            {cooldown && data.retry_at !== null && (
              <p className="text-muted-foreground text-sm">
                You can check again after {date(data.retry_at)}.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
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
              {action?.(data)}
            </div>
          </>
        )}
        {(error || data?.error) && (
          <Alert variant="destructive">
            <AlertDescription>{error || data?.error}</AlertDescription>
          </Alert>
        )}
        {!data && error && (
          <Button
            type="button"
            variant="outline"
            onClick={() => setReload((value) => value + 1)}
          >
            Retry loading settings
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
