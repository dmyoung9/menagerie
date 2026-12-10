import { useEffect, useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Progress } from '@/components/ui/progress';
import * as d from '@/decode';
import { bytes } from '@/lib/formatters';
import { api, message, readApi, waitForToken } from '@/ui';

const installPath = '/api/app-updates/install';
const versionPattern = /^[0-9]+\.[0-9]+\.[0-9]+(?:-beta[1-9][0-9]*)?$/;
const progressState = d.oneOf(
  'idle',
  'downloading',
  'verifying',
  'ready',
  'draining',
  'restarting',
  'complete',
  'rolled_back',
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
  canUpdate: boolean;
  releaseUrl?: string | null;
};
const isBusy = (value: InstallProgress | null) =>
  value?.state === 'downloading' ||
  value?.state === 'verifying' ||
  value?.state === 'ready' ||
  value?.state === 'draining' ||
  value?.state === 'restarting';

export function AppUpdateInstall({
  method,
  target,
  releaseUrl,
  canUpdate,
}: Props) {
  const officialRelease =
    typeof releaseUrl === 'string' &&
    /^https:\/\/github\.com\/dmyoung9\/menagerie\/releases\/tag\/v[0-9]+\.[0-9]+\.[0-9]+(?:-beta[1-9][0-9]*)?$/.test(
      releaseUrl,
    )
      ? releaseUrl
      : null;
  if (method === 'managed-linux' && canUpdate)
    return <LinuxUpdateInstall target={target} />;
  if (!target) return null;
  const guidance = {
    'managed-linux':
      'The managed updater is unavailable on this installation. Use the official Linux installer.',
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
          <a
            className={buttonVariants({ variant: 'outline' })}
            href={officialRelease}
            target="_blank"
            rel="noreferrer"
          >
            Open official release
          </a>
        )}
      </CardContent>
    </Card>
  );
}

function LinuxUpdateInstall({ target }: { target: string | null }) {
  const [update, setUpdate] = useState<InstallProgress | null>(null);
  const [error, setError] = useState('');
  const [action, setAction] = useState<'start' | 'cancel' | null>(null);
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
        if (busy) {
          setError('');
          try {
            const status = (await api(
              '/api/status',
              undefined,
              controller.signal,
            )) as { version?: string };
            if (active && target && status.version === target) {
              setUpdate({
                state: 'complete',
                version: target,
                bytes_received: 0,
                bytes_total: null,
                message: null,
              });
              return;
            }
          } catch {
            // The daemon may be between versions.
          }
          if (active) timer = setTimeout(() => void refresh(), 1500);
        } else setError(message(e));
      }
    }
    void refresh();
    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [busy, target]);

  async function run(operation: 'start' | 'cancel') {
    setAction(operation);
    setError('');
    try {
      await waitForToken();
      setUpdate(
        await readApi(
          installPath + '/' + operation,
          snapshot,
          operation === 'start' ? { version: target } : {},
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
          Menagerie verifies the release, waits for active work to finish, and
          restarts. Your models, deployments, and settings stay in place.
        </p>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        {update?.message && (
          <p
            role={
              ['failed', 'rolled_back'].includes(update.state)
                ? 'alert'
                : 'status'
            }
          >
            {update.message}
          </p>
        )}
        {busy && update && (
          <div className="flex w-full flex-col gap-2">
            <span className="tabular-nums">
              {update.state === 'verifying'
                ? 'Verifying release'
                : update.state === 'restarting'
                  ? 'Restarting Menagerie…'
                  : update.state === 'draining' || update.state === 'ready'
                    ? 'Waiting for active requests and downloads to finish…'
                    : 'Downloading update'}
              {update.version ? ` · ${update.version}` : ''}
              {update.bytes_total != null && update.bytes_total > 0
                ? ` · ${bytes(update.bytes_received)} of ${bytes(update.bytes_total)}`
                : ''}
            </span>
            <Progress aria-label="Update progress" value={fraction} />
          </div>
        )}
        {!busy &&
          validTarget &&
          (update?.state !== 'complete' || update.version !== target) && (
            <Button
              type="button"
              disabled={!!action || !update}
              onClick={() => void run('start')}
            >
              {action === 'start' ? 'Starting…' : `Update to ${target}`}
            </Button>
          )}
        {update && ['downloading', 'verifying'].includes(update.state) && (
          <Button
            type="button"
            variant="outline"
            disabled={!!action}
            onClick={() => void run('cancel')}
          >
            {action === 'cancel' ? 'Cancelling…' : 'Cancel update'}
          </Button>
        )}
        {update?.state === 'complete' && (
          <p role="status">Updated to {update.version}</p>
        )}
      </CardContent>
    </Card>
  );
}
