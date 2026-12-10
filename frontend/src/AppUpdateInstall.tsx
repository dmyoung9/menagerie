import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import * as d from '@/decode';
import { bytes } from '@/lib/formatters';
import { api, CopyButton, message, readApi, waitForToken } from '@/ui';

const installPath = '/api/app-updates/install';
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-beta[1-9][0-9]*)?$/;
const progressState = d.oneOf(
  'idle',
  'downloading',
  'verifying',
  'ready',
  'cancelled',
  'failed',
);

type InstallProgress = {
  state: ReturnType<typeof progressState>;
  version: string | null;
  bytes_received: number;
  bytes_total: number | null;
  message: string | null;
};
const snapshot = d.object<InstallProgress>({
  state: progressState,
  version: d.nullable(d.string),
  bytes_received: d.number,
  bytes_total: d.nullable(d.number),
  message: d.nullable(d.string),
});
type Props = {
  method: 'managed-linux' | 'native-windows' | 'container' | 'unmanaged';
  target: string | null;
  local: boolean;
  releaseUrl?: string | null;
};
const isBusy = (value: InstallProgress | null) =>
  value?.state === 'downloading' || value?.state === 'verifying';

function directLocalDashboard() {
  const url = window.location;
  return (
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  );
}

export function AppUpdateInstall({ method, target, releaseUrl, local }: Props) {
  const officialRelease =
    typeof releaseUrl === 'string' &&
    /^https:\/\/github\.com\/dmyoung9\/menagerie\/releases\/tag\/v[0-9]+\.[0-9]+\.[0-9]+(?:-beta[1-9][0-9]*)?$/.test(
      releaseUrl,
    )
      ? releaseUrl
      : null;
  if (method === 'managed-linux' && local && directLocalDashboard())
    return <LinuxUpdateInstall target={target} />;
  if (!target) return null;
  const guidance = {
    'managed-linux':
      'Open the local dashboard on the machine running Menagerie to stage an update. This dashboard can only show release information.',
    'native-windows':
      'Download the Windows setup from the official release. Run it on the Windows computer, in the same account, over the existing installation. Menagerie does not run it or dismiss Windows prompts for you.',
    container:
      'Update this container in the same place you manage it. In Unraid, use its container interface. With Docker Compose or another manager, set the new image tag there and recreate the container with the existing data volume.',
    unmanaged:
      'Update this installation with the same source or package manager you used to install it. Menagerie does not replace it from the dashboard.',
  }[method];
  return (
    <Card>
      <CardHeader>
        <CardTitle>Install update</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <p className="text-muted-foreground">{guidance}</p>
        {officialRelease && (
          <Button
            variant="outline"
            nativeButton={false}
            render={
              <a href={officialRelease} target="_blank" rel="noreferrer" />
            }
          >
            Open official release
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function LinuxUpdateInstall({ target }: { target: string | null }) {
  const [update, setUpdate] = useState<InstallProgress | null>(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState<'stage' | 'cancel' | null>(null);
  const busy = isBusy(update);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    async function refresh() {
      try {
        const value = snapshot(
          await api(installPath, undefined, controller.signal),
          installPath,
        );
        if (!active) return;
        setUpdate(value);
        setError('');
        if (isBusy(value)) timer = setTimeout(() => void refresh(), 1000);
      } catch (e) {
        if (!active) return;
        setError(message(e));
        if (busy) timer = setTimeout(() => void refresh(), 4000);
      }
    }
    void refresh();
    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [busy]);

  async function run(operation: 'stage' | 'cancel') {
    setAction(operation);
    setError('');
    try {
      await waitForToken();
      setUpdate(
        await readApi(
          installPath + '/' + operation,
          snapshot,
          operation === 'stage' ? { version: target } : {},
        ),
      );
    } catch (e) {
      setError(message(e));
    } finally {
      setAction(null);
    }
  }
  if (!target && (!update || update.state === 'idle') && !error) return null;
  const validTarget = !!target && versionPattern.test(target);
  const readyVersion =
    update?.state === 'ready' &&
    update.version &&
    versionPattern.test(update.version)
      ? update.version
      : null;
  const apply = readyVersion
    ? `menagerie app-update apply --version ${readyVersion} --confirm`
    : null;
  const fraction =
    update && update.bytes_total != null && update.bytes_total > 0
      ? Math.min(
          100,
          Math.max(0, (update.bytes_received / update.bytes_total) * 100),
        )
      : null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Install update</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-3">
        <p className="text-muted-foreground">
          Download and verify the update without stopping Menagerie. Apply it
          separately when requests and downloads have finished.
        </p>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {update?.message && (
          <p role={update.state === 'failed' ? 'alert' : 'status'}>
            {update.message}
          </p>
        )}
        {busy && update && (
          <div className="flex w-full flex-col gap-2">
            <span className="tabular-nums">
              {update.state === 'verifying'
                ? 'Verifying release'
                : 'Downloading update'}
              {update.version ? ` · ${update.version}` : ''}
              {update.bytes_total != null && update.bytes_total > 0
                ? ` · ${bytes(update.bytes_received)} of ${bytes(update.bytes_total)}`
                : ''}
            </span>
            <Progress aria-label="Update staging progress" value={fraction} />
          </div>
        )}
        {!busy && validTarget && readyVersion !== target && (
          <Button
            type="button"
            disabled={!!action || !update}
            onClick={() => void run('stage')}
          >
            {action === 'stage' ? 'Starting…' : `Stage ${target}`}
          </Button>
        )}
        {busy && (
          <Button
            type="button"
            variant="outline"
            disabled={!!action}
            onClick={() => void run('cancel')}
          >
            {action === 'cancel' ? 'Cancelling…' : 'Cancel staging'}
          </Button>
        )}
        {apply && (
          <div className="grid w-full min-w-0 gap-2">
            <h3 className="text-base font-semibold">
              {readyVersion} is ready to apply
            </h3>
            <p>
              Wait for running work, then stop Menagerie normally. Run this
              command on the Menagerie machine before starting it again.
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md bg-muted p-2">
              <code className="break-all">{apply}</code>
              <CopyButton value={apply} label="Copy apply command" />
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
