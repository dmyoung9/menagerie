import { Cpu, Gpu } from 'lucide-react';
import {
  Card,
  CardContent,
  CardDescription,
  CardTitle,
} from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { measuredMemoryPlacement } from '../memory-placement';
import type { Deployment } from '../types';

const kinds = [
  ['weightsBytes', 'Model weights', 'bg-emerald-500'],
  ['mappedWeightsBytes', 'Model weights · CPU-mapped', 'bg-emerald-500'],
  ['contextBytes', 'Context buffers', 'bg-violet-400'],
  ['kvBytes', 'Main KV cache', 'bg-violet-400'],
  ['computeBytes', 'Compute buffers', 'bg-amber-400'],
  ['pinnedComputeBytes', 'Compute buffers · pinned', 'bg-amber-400'],
  ['draftKvBytes', 'Draft KV cache', 'bg-violet-600'],
  ['draftComputeBytes', 'Draft compute buffers', 'bg-amber-600'],
  ['pinnedDraftComputeBytes', 'Draft compute · pinned', 'bg-amber-600'],
  ['projectorComputeBytes', 'Projector compute', 'bg-stone-400'],
] as const;

function allocation(bytes: number) {
  if (bytes === 0) return '0 GiB';
  const mib = bytes / 1024 ** 2;
  return mib >= 1024
    ? (mib / 1024).toFixed(2) + ' GiB'
    : mib.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' MiB';
}

export function DeploymentMemoryPlacement({
  deployment,
  delayed,
}: {
  deployment: Deployment;
  delayed: boolean;
}) {
  const observation = deployment.runtime_observation;
  const placement = measuredMemoryPlacement(observation);
  const active = ['READY', 'DEGRADED', 'LOADING'].includes(deployment.state);
  const awaitingLoad =
    !active ||
    ['unloaded', 'sleeping', 'loading'].includes(observation?.residency ?? '');
  const state = delayed
    ? placement
      ? 'Last reported'
      : 'Updating'
    : placement
      ? 'Runtime reported'
      : awaitingLoad
        ? 'Model not loaded'
        : 'Placement unavailable';
  const devices = [...(placement?.devices ?? [])].sort(
    (a, b) => Number(a.kind === 'host') - Number(b.kind === 'host'),
  );
  const displayedKinds = kinds.filter(([key]) =>
    placement?.devices.some((device) => device[key] !== undefined),
  );
  const scale = placement
    ? Math.max(
        1,
        ...placement.devices.map((device) =>
          displayedKinds.reduce((sum, [key]) => sum + (device[key] ?? 0), 0),
        ),
      )
    : 1;
  return (
    <section aria-label="Memory placement" className="mb-5">
      <Card className="gap-0 p-4 sm:p-5">
        <CardContent className="space-y-4 p-0">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
            <div>
              <CardTitle>Memory placement</CardTitle>
              <CardDescription className="mt-1">
                {placement
                  ? delayed
                    ? 'Last known allocations · reconnecting automatically'
                    : 'Allocations by device after model load'
                  : delayed
                    ? 'Waiting for a current reading from the runtime.'
                    : awaitingLoad
                      ? 'Placement is available after the model loads, if the runtime reports it.'
                      : 'This runtime session did not report a placement breakdown.'}
              </CardDescription>
            </div>
            <Badge variant={placement && !delayed ? 'secondary' : 'outline'}>
              {state}
            </Badge>
          </div>
          {placement && (
            <>
              <div className="grid gap-3 md:grid-cols-2">
                {devices.map((device, index) => {
                  const total = displayedKinds.reduce(
                    (sum, [key]) => sum + (device[key] ?? 0),
                    0,
                  );
                  const host = device.kind === 'host';
                  const Icon = host ? Cpu : Gpu;
                  return (
                    <div
                      key={index}
                      className="min-w-0 rounded-lg border bg-muted/45 p-3.5"
                    >
                      <h3 className="flex items-center gap-2 break-words font-heading text-base font-semibold">
                        <Icon
                          size={16}
                          aria-hidden
                          className={
                            host
                              ? 'shrink-0 text-amber-400'
                              : 'shrink-0 text-emerald-400'
                          }
                        />
                        <span className="min-w-0 break-words">
                          {host
                            ? 'System RAM'
                            : device.name
                              ? 'GPU VRAM · ' + device.name
                              : 'GPU VRAM'}
                        </span>
                      </h3>
                      <p className="mt-1 text-xs text-muted-foreground">
                        <strong className="font-semibold text-foreground">
                          {allocation(total)}
                        </strong>{' '}
                        of reported allocations
                      </p>
                      <div
                        className="mt-3 flex h-2.5 overflow-hidden rounded-[4px] bg-background/70"
                        aria-hidden
                      >
                        {displayedKinds.map(([key, , color]) =>
                          device[key] ? (
                            <span
                              key={key}
                              className={color}
                              style={{
                                width: (device[key] / scale) * 100 + '%',
                              }}
                            />
                          ) : null,
                        )}
                      </div>
                      <dl className="mt-2 divide-y">
                        {displayedKinds
                          .filter(([key]) => device[key] !== undefined)
                          .map(([key, label, color]) => (
                            <div
                              key={key}
                              className="flex justify-between gap-2 py-1.5 text-xs"
                            >
                              <dt className="flex items-center gap-1.5">
                                <span
                                  aria-hidden
                                  className={
                                    'size-1.5 shrink-0 rounded-xs ' + color
                                  }
                                />
                                {label}
                              </dt>
                              <dd className="text-right font-medium tabular-nums">
                                {device[key] === undefined
                                  ? 'Not reported'
                                  : allocation(device[key])}
                              </dd>
                            </div>
                          ))}
                      </dl>
                    </div>
                  );
                })}
              </div>
              {placement.layers && (
                <p className="text-sm">
                  <strong
                    className={
                      placement.layers.gpu < placement.layers.total
                        ? 'text-amber-300'
                        : undefined
                    }
                  >
                    {placement.layers.gpu} of {placement.layers.total} layers on
                    GPU
                  </strong>
                  {placement.layers.gpu < placement.layers.total
                    ? ' · Partial CPU offload'
                    : ''}
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                {placement.contextTokens !== undefined
                  ? placement.contextTokens.toLocaleString() +
                    ' allocated context tokens. '
                  : ''}
                Bars compare reported allocations, not device capacity.
                Unreported allocations are not counted.
              </p>
            </>
          )}
          {!placement && !awaitingLoad && !delayed && (
            <p className="text-xs text-muted-foreground">
              Process usage totals don’t show whether weights or cache are on
              the CPU.
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
