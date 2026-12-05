import { useEffect, useState, type ReactNode } from 'react';
import { deploymentLive, deploymentThroughput } from '../contracts';
import { api, readApi } from '../ui';
import type {
  Deployment,
  DeploymentLive,
  DeploymentThroughput,
} from '../types';
import { DeploymentExpertActivity } from './deployment-expert-activity';
import { DeploymentThroughputCard } from './deployment-throughput';

export function DeploymentLiveCards({
  deployment,
  delayed,
  children,
}: {
  deployment: Deployment;
  delayed: boolean;
  children: ReactNode;
}) {
  const [snapshot, setSnapshot] = useState<DeploymentThroughput>();
  const [pushed, setPushed] = useState<DeploymentLive>();
  const [delayedRequest, setDelayedRequest] = useState(false);
  const id = deployment.id;
  useEffect(() => {
    const controller = new AbortController();
    const path = '/api/deployments/' + encodeURIComponent(id);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let streamHealthy = false;
    let polling = false;
    const open =
      typeof EventSource === 'function'
        ? new EventSource(path + '/live')
        : undefined;

    const poll = async () => {
      if (controller.signal.aborted || streamHealthy || polling) return;
      polling = true;
      try {
        const value = await readApi(
          path + '/throughput/current',
          deploymentThroughput,
          undefined,
          (url) =>
            api(
              url,
              undefined,
              AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
            ),
        );
        if (!controller.signal.aborted && !streamHealthy) {
          setSnapshot(value);
          setDelayedRequest(false);
        }
      } catch {
        if (!controller.signal.aborted && !streamHealthy)
          setDelayedRequest(true);
      } finally {
        polling = false;
        if (!controller.signal.aborted && !streamHealthy)
          timer = setTimeout(poll, 2000);
      }
    };
    const fallback = () => {
      clearTimeout(watchdog);
      if (streamHealthy) setPushed(undefined);
      streamHealthy = false;
      clearTimeout(timer);
      void poll();
    };
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(fallback, 6500);
    };
    if (open) {
      open.onerror = fallback;
      open.addEventListener('heartbeat', () => {
        if (streamHealthy) armWatchdog();
      });
      open.addEventListener('deployment-live', (event) => {
        try {
          const reading = deploymentLive(
            JSON.parse((event as MessageEvent<string>).data),
          );
          if (reading.deployment_id !== id || controller.signal.aborted) return;
          streamHealthy = true;
          clearTimeout(timer);
          setPushed(reading);
          setSnapshot(reading.throughput);
          setDelayedRequest(false);
          armWatchdog();
        } catch {
          // Ignore malformed snapshots and retain the polling fallback.
        }
      });
    }
    if (open) timer = setTimeout(poll, 500);
    else void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(watchdog);
      open?.close();
    };
  }, [id]);

  const source = pushed?.observation;
  const expertDeployment = pushed
    ? {
        ...deployment,
        inflight: pushed.throughput.inflight,
        runtime_observation: {
          ...deployment.runtime_observation,
          source: deployment.runtime_observation?.source ?? 'runtime',
          residency: source?.residency ?? 'unknown',
          expert_activity: source?.expert_activity ?? null,
        },
      }
    : deployment;

  return (
    <>
      <DeploymentThroughputCard
        deploymentId={id}
        snapshot={snapshot}
        delayed={delayedRequest}
      />
      {children}
      <DeploymentExpertActivity
        deployment={expertDeployment}
        delayed={pushed ? false : delayed}
        liveAllowed={source?.expert_live}
      />
    </>
  );
}
