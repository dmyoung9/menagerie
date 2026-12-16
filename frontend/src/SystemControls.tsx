import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { CodeBlock } from '@/components/ui/code-block';
import { useConfirmation } from '@/hooks/use-confirmation';
import { api, message } from './ui';
import * as d from './decode';

type SystemState = {
  restart_supported: boolean;
  logs_supported?: boolean;
  restart_reason?: string | null;
  restart_error?: string | null;
  restart_state?: 'idle' | 'draining' | 'restarting' | 'failed';
  boot_id: string;
};
const system = d.object<SystemState>({
  restart_supported: d.boolean,
  logs_supported: d.optional(d.boolean),
  restart_reason: d.optional(d.nullable(d.string)),
  restart_error: d.optional(d.nullable(d.string)),
  restart_state: d.optional(
    d.oneOf('idle', 'draining', 'restarting', 'failed'),
  ),
  boot_id: d.string,
});
const restart = d.object<{ state: 'draining'; boot_id: string }>({
  state: d.oneOf('draining'),
  boot_id: d.string,
});
const logs = d.object<{ text: string }>({ text: d.string });
type System = ReturnType<typeof system>;

export function SystemControls({ onRestarted }: { onRestarted: () => void }) {
  const [info, setInfo] = useState<System>();
  const [infoError, setInfoError] = useState('');
  const [notice, setNotice] = useState('');
  const [restartError, setRestartError] = useState('');
  const [restarting, setRestarting] = useState(false);
  const [logText, setLogText] = useState<string>();
  const [logError, setLogError] = useState('');
  const [loadingLogs, setLoadingLogs] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const { confirm, confirmation } = useConfirmation();

  const inspect = async (signal: AbortSignal) =>
    system(
      await api(
        '/api/system',
        undefined,
        AbortSignal.any([signal, AbortSignal.timeout(4000)]),
      ),
    );

  useEffect(() => {
    const lifetime = new AbortController();
    controller.current = lifetime;
    void inspect(lifetime.signal).then(
      (data) => {
        if (!lifetime.signal.aborted) setInfo(data);
      },
      (error) => {
        if (!lifetime.signal.aborted) setInfoError(message(error));
      },
    );
    return () => lifetime.abort();
  }, []);

  async function requestRestart() {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || !info?.restart_supported || restarting)
      return;
    if (
      !(await confirm(
        'Active requests will be allowed to finish. Menagerie may be briefly unavailable while it restarts.',
        'Restart server',
        { title: 'Restart Menagerie?' },
      ))
    )
      return;
    if (signal.aborted) return;
    setRestartError('');
    setNotice('');
    setRestarting(true);
    try {
      const result = restart(
        await api(
          '/api/system/restart',
          {},
          AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        ),
      );
      setNotice('Restart requested. Waiting for the server to return…');
      const deadline = performance.now() + 120_000;
      while (!signal.aborted && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (signal.aborted) return;
        let next: System;
        try {
          next = await inspect(signal);
        } catch {
          continue;
        }
        if (signal.aborted) return;
        if (
          next.boot_id === result.boot_id &&
          next.restart_state === 'failed'
        ) {
          setInfo(next);
          setNotice('');
          setRestartError(
            next.restart_error || 'The restart could not be completed.',
          );
          return;
        }
        if (
          next.boot_id === result.boot_id &&
          next.restart_state === 'restarting'
        )
          setNotice('Server is restarting. Waiting for it to return…');
        if (next.boot_id !== result.boot_id) {
          setInfo(next);
          setNotice('Server restarted.');
          onRestarted();
          return;
        }
      }
      if (!signal.aborted) {
        setNotice('');
        setRestartError(
          'Could not confirm that the server restarted. It may still be waiting for active work to finish.',
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        setNotice('');
        setRestartError(
          error instanceof DOMException && error.name === 'TimeoutError'
            ? 'The server did not confirm the restart request. Check that it is available before trying again.'
            : message(error),
        );
      }
    } finally {
      if (!signal.aborted) setRestarting(false);
    }
  }

  const logsSupported =
    info?.logs_supported ?? info?.restart_supported ?? false;
  async function fetchLogs() {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setLoadingLogs(true);
    setLogError('');
    try {
      const read = logs(
        await api(
          '/api/system/logs',
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        ),
      );
      if (!signal.aborted) setLogText(read.text);
    } catch (error) {
      if (!signal.aborted) setLogError(message(error));
    } finally {
      if (!signal.aborted) setLoadingLogs(false);
    }
  }

  return (
    <>
      {confirmation}
      <Card className="mb-5 min-w-0">
        <CardHeader>
          <CardTitle>Server restart</CardTitle>
          <CardDescription>
            Restart Menagerie without changing the installed version.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button
            variant="outline"
            disabled={!info?.restart_supported || restarting}
            onClick={() => void requestRestart()}
          >
            {restarting ? 'Waiting for restart…' : 'Restart server'}
          </Button>
          {infoError && (
            <p role="alert" className="text-sm text-destructive">
              {infoError}
            </p>
          )}
          {info?.restart_supported === false && (
            <p className="text-sm text-muted-foreground">
              {info.restart_reason ||
                'Restart is unavailable for this installation.'}
            </p>
          )}
          {notice && (
            <p role="status" className="text-sm">
              {notice}
            </p>
          )}
          {restartError && (
            <p role="alert" className="text-sm text-destructive">
              {restartError}
            </p>
          )}
        </CardContent>
      </Card>
      <Card className="mb-5 min-w-0">
        <CardHeader>
          <CardTitle>System logs</CardTitle>
          <CardDescription>
            Read recent messages from the Menagerie server.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button
            variant="outline"
            disabled={!logsSupported || loadingLogs}
            onClick={() => void fetchLogs()}
          >
            {loadingLogs
              ? 'Loading logs…'
              : logText === undefined
                ? 'View logs'
                : 'Refresh logs'}
          </Button>
          {info && !logsSupported && (
            <p className="text-sm text-muted-foreground">
              Open the dashboard on the server itself to view its logs.
            </p>
          )}
          {logError && (
            <p role="alert" className="text-sm text-destructive">
              {logError}
            </p>
          )}
          {logText !== undefined && (
            <CodeBlock
              text={logText}
              title="Server logs"
              copyLabel="Copy server logs"
              followTail
              placeholder="No recent server logs."
            />
          )}
        </CardContent>
      </Card>
    </>
  );
}
