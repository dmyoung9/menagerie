import { MakeRoom } from './components/make-room';
import { Activity, Cpu, MemoryStick, Play, Square } from 'lucide-react';
import { DeploymentCardGlyph } from '@/components/deployment-icon';
import { StatusBadge } from '@/components/label-patterns';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { finite, memory } from '@/lib/formatters';
import { Menu, Status } from './ui';
import {
  clientModelId,
  deploymentPresentation,
  runtimeOwner,
} from './deployment-presentation';
import type {
  AppStatus,
  DecodeSample,
  Deployment,
  DeploymentActions,
  DeploymentSet,
  ModelRequestThroughput,
} from './types';
import { measuredMemoryPlacement } from './memory-placement';
import './catalog.css';

const traceSeconds = 30;

function measuredVram(model: Deployment) {
  // Shared router process totals are not model allocations.
  const allocations = measuredMemoryPlacement(model.runtime_observation)
    ?.devices.filter((device) => device.kind === 'device')
    .flatMap((device) => [
      device.weightsBytes,
      device.contextBytes,
      device.computeBytes,
      device.kvBytes,
      device.draftKvBytes,
      device.draftComputeBytes,
      device.projectorComputeBytes,
    ])
    .filter(finite);
  return allocations?.length
    ? memory(allocations.reduce((total, value) => total + value, 0) / 1024 ** 2)
    : null;
}

function trace(samples: DecodeSample[], sampleTime: number) {
  const points = samples.filter(
    (point) =>
      finite(point.rate) &&
      point.rate > 0 &&
      point.ts >= sampleTime - traceSeconds &&
      point.ts <= sampleTime + 1,
  );
  if (!points.length) return null;
  const end = Math.max(sampleTime, points.at(-1)!.ts);
  const ceiling = Math.max(...points.map((point) => point.rate));
  const segments: { x: number; y: number }[][] = [];
  let prior: DecodeSample | undefined;
  for (const point of points) {
    if (prior?.segment !== point.segment || !segments.length) segments.push([]);
    segments.at(-1)!.push({
      x: Math.max(2, 298 - ((end - point.ts) / traceSeconds) * 296),
      y: 34 - (point.rate / ceiling) * 30,
    });
    prior = point;
  }
  return segments;
}

function LiveDecode({
  model,
  reading,
  delayed,
}: {
  model: Deployment;
  reading?: ModelRequestThroughput;
  delayed: boolean;
}) {
  const rate = reading?.generation_tok_s;
  if (delayed || !reading || !finite(rate) || rate <= 0 || !model.inflight)
    return null;
  const segments = trace(reading.trend ?? [], reading.ts);
  const vram = measuredVram(model);
  return (
    <div className="min-w-0 rounded-md border bg-background/55 px-2 py-1.5">
      <div className="discover-result-metrics">
        <span className="text-foreground">
          <Activity aria-hidden="true" />
          <b>{model.inflight} active</b>
        </span>
        <span>
          <b className="text-foreground">{rate.toFixed(1)}</b> tok/s
        </span>
        {vram && (
          <span>
            <MemoryStick aria-hidden="true" />
            <b className="text-foreground">{vram}</b> model VRAM
          </span>
        )}
      </div>
      {segments && (
        <svg
          className="mt-1 block h-10 w-full text-emerald-400"
          viewBox="0 0 300 38"
          preserveAspectRatio="none"
          role="img"
          aria-label="Live output token rate over the last 30 seconds"
        >
          <line x1="0" y1="36" x2="300" y2="36" className="stroke-border" />
          {segments.map((segment) =>
            segment.length === 1 ? (
              <circle
                key={segment[0].x}
                cx={segment[0].x}
                cy={segment[0].y}
                r="2"
                fill="currentColor"
              />
            ) : (
              <polyline
                key={segment[0].x}
                points={segment.map(({ x, y }) => `${x},${y}`).join(' ')}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                vectorEffect="non-scaling-stroke"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ),
          )}
        </svg>
      )}
    </div>
  );
}

export function ConfiguredModels({
  rows,
  pools,
  actions,
  connect,
  status,
  metricsDelayed = false,
}: {
  rows: Deployment[];
  pools: DeploymentSet[];
  connect: (alias: string) => void;
  actions: DeploymentActions;
  status?: AppStatus | null;
  metricsDelayed?: boolean;
}) {
  const readings = new Map(
    (
      status?.model_request_throughput ??
      (status?.current_request_throughput
        ? [status.current_request_throughput]
        : [])
    ).map((reading) => [reading.deployment_id, reading]),
  );
  const delayed = metricsDelayed || status?.host.stale === true;
  return (
    <MakeRoom
      className="catalog-grid"
      surface="grid"
      order={rows.map(({ id }) => id)}
      aria-label="Configured deployments"
    >
      {rows.map((model) => {
        const owner = runtimeOwner(model, pools);
        const display = deploymentPresentation(model, owner);
        const alias = clientModelId(model);
        const path = `#/deployments/${encodeURIComponent(model.id)}`;
        const queue =
          !delayed && (status?.model_request_queue?.[model.id] ?? 0);
        return (
          <article
            key={model.id}
            data-make-room-item={model.id}
            className="discover-result"
            aria-label={model.name}
            data-deployment-card=""
          >
            <a
              className="model-tile-heading discover-result-heading"
              href={path}
              aria-label={model.name}
            >
              <span className="model-tile-icon text-foreground">
                <DeploymentCardGlyph deployment={model} />
              </span>
              <div className="model-tile-identity">
                <code className="model-tile-source break-all text-xs">
                  {alias}
                </code>
                <h2 className="model-tile-title">{model.name}</h2>
              </div>
            </a>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span aria-label="Client access">
                <StatusBadge tone={display.published ? 'success' : 'neutral'}>
                  {display.published ? 'Available' : display.clientLabel}
                </StatusBadge>
              </span>
              <span aria-label="Model memory">
                <Status value={display.memory} />
              </span>
              {display.clientHint && (
                <span className="text-xs text-muted-foreground">
                  {display.clientHint}
                </span>
              )}
              {queue && queue > 0 ? (
                <Status
                  value={`${queue} request${queue === 1 ? '' : 's'} queued`}
                />
              ) : null}
              {model.changes_pending && (
                <StatusBadge tone="warning">Changes pending</StatusBadge>
              )}
            </div>
            <LiveDecode
              model={model}
              reading={readings.get(model.id)}
              delayed={delayed}
            />
            <div className="discover-result-footer flex-wrap">
              {owner ? (
                <a
                  href={`#/deployments/${encodeURIComponent(owner.id)}`}
                  className="inline-flex min-w-0 items-center gap-1.5 break-all text-xs text-muted-foreground underline decoration-muted-foreground/40 underline-offset-4 hover:text-foreground focus-visible:outline-2"
                  aria-label={`Open ${owner.name} pool`}
                >
                  <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
                  {owner.name}
                </a>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Cpu className="size-3.5 shrink-0" aria-hidden="true" />
                  Dedicated runtime
                </span>
              )}
              <div className="actions ml-auto flex flex-wrap justify-end gap-1">
                {!model.enabled && display.canToggle ? (
                  <Button
                    variant="outline"
                    onClick={() => actions.enable(model, true)}
                  >
                    Enable
                  </Button>
                ) : display.canLoad ? (
                  <Button
                    variant="outline"
                    onClick={() => actions.load('deployments', model)}
                  >
                    <Play aria-hidden="true" /> Load model
                  </Button>
                ) : display.canUnloadModel ? (
                  <Button
                    variant="outline"
                    onClick={() => actions.unloadModel(model)}
                  >
                    <Square aria-hidden="true" /> Unload model
                  </Button>
                ) : display.memory === 'Loaded' && !display.shared ? (
                  <Button
                    variant="outline"
                    onClick={() => actions.stop('deployments', model)}
                  >
                    <Square aria-hidden="true" /> Unload model
                  </Button>
                ) : display.published ? (
                  <Button variant="outline" onClick={() => connect(alias)}>
                    Connect
                  </Button>
                ) : null}
                <Menu label={'Actions for ' + model.name}>
                  <DropdownMenuItem
                    render={<a href={path + '/configuration'} />}
                  >
                    Edit settings
                  </DropdownMenuItem>
                  <DropdownMenuItem render={<a href={path + '/logs'} />}>
                    Logs
                  </DropdownMenuItem>
                  {model.enabled && (
                    <DropdownMenuItem
                      disabled={!display.canToggle}
                      onClick={() => actions.enable(model, false)}
                    >
                      Disable for clients
                    </DropdownMenuItem>
                  )}
                  {display.published &&
                    (display.canLoad ||
                      display.canUnloadModel ||
                      !display.shared) && (
                      <DropdownMenuItem onClick={() => connect(alias)}>
                        Connect client
                      </DropdownMenuItem>
                    )}
                </Menu>
              </div>
            </div>
          </article>
        );
      })}
    </MakeRoom>
  );
}
