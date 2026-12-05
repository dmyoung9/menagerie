import type { ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Card } from '@/components/ui/card';
import {
  finite,
  memory,
  percent,
  temperature,
  timestamp,
  tokenRate,
} from '@/lib/formatters';
import type { AppStatus, ModelRequestThroughput } from './types';
import { OverviewPlacement } from '@/components/overview-placement';

function Reading({
  label,
  value,
  max = 100,
  children,
}: {
  label: string;
  value?: number | null;
  max?: number | null;
  children: ReactNode;
}) {
  return (
    <dl className="flex min-h-16 min-w-0 flex-col gap-1.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="flex flex-col gap-1.5 text-sm font-medium tabular-nums">
        <span>{children}</span>
        {finite(value) && finite(max) && max > 0 && (
          <meter
            aria-label={label}
            value={Math.max(0, Math.min(value, max))}
            max={max}
          />
        )}
      </dd>
    </dl>
  );
}

function capacity(used: unknown, total: unknown) {
  if (!finite(used)) return 'Not reported';
  return finite(total) ? `${memory(used)} / ${memory(total)}` : memory(used);
}

function liveTokenRate(reading?: ModelRequestThroughput | null) {
  return finite(reading?.generation_tok_s) && reading.generation_tok_s > 0
    ? tokenRate(reading.generation_tok_s)
    : finite(reading?.prefill_tok_s)
      ? `${reading.prefill_tok_s.toFixed(1)} prompt tokens/s`
      : 'Live rate not reported';
}

export function OverviewLive({
  status,
  metricsDelayed,
}: {
  status: AppStatus;
  metricsDelayed: boolean;
}) {
  const { host } = status;
  const hostCurrent = Boolean(host.ts && !host.stale && !metricsDelayed);
  const active = status.deployments.filter(
    (model) => (model.inflight ?? 0) > 0,
  );
  const requestCount = active.reduce(
    (count, model) => count + (model.inflight ?? 0),
    0,
  );
  const reported = status.current_request_throughput;
  const current =
    !metricsDelayed &&
    active.some((model) => model.id === reported?.deployment_id)
      ? reported
      : null;
  const last = status.latest_request_throughput;
  const sample = current ?? last;
  const measuredModel = status.deployments.find(
    (model) => model.id === sample?.deployment_id,
  );
  const liveRate = liveTokenRate(current);
  const concurrent = !metricsDelayed && active.length > 1;
  const perModel = new Map(
    (status.model_request_throughput ?? (current ? [current] : [])).map(
      (reading) => [reading.deployment_id, reading],
    ),
  );
  const lastRate = finite(last?.generation_tok_s)
    ? tokenRate(last.generation_tok_s)
    : finite(last?.prefill_tok_s)
      ? `${last.prefill_tok_s.toFixed(1)} prompt tokens/s`
      : null;
  const ramUsed =
    finite(host.ram_total_mib) && finite(host.ram_available_mib)
      ? Math.max(0, host.ram_total_mib - host.ram_available_mib)
      : null;
  return (
    <section className="mb-6" aria-labelledby="overview-live">
      <div className="section-heading">
        <h2 id="overview-live">Right now</h2>
        <a href="#/hardware">
          Hardware details <ArrowUpRight aria-hidden="true" size={14} />
        </a>
      </div>
      <Card className="grid min-w-0 gap-0 p-0 lg:grid-cols-[minmax(14rem,0.9fr)_minmax(0,2fr)]">
        <div className="min-w-0 border-b p-4 lg:border-r lg:border-b-0">
          <h3 className="text-xs font-medium text-muted-foreground">
            Token throughput
          </h3>
          <p className="mt-1 font-heading text-xl font-semibold tabular-nums">
            {metricsDelayed
              ? 'Updating…'
              : concurrent
                ? `${active.length} active models`
                : requestCount > 0
                  ? liveRate
                  : 'Idle'}
          </p>
          <p className="mt-1 min-h-4 text-xs text-muted-foreground">
            {metricsDelayed
              ? 'Fetching current request activity'
              : requestCount > 0
                ? `${requestCount} active request${requestCount === 1 ? '' : 's'}`
                : 'No active requests'}
            {!metricsDelayed && status.queue > 0 && ` · ${status.queue} queued`}
            {!concurrent &&
              current &&
              finite(current.generation_tok_s) &&
              current.generation_tok_s > 0 &&
              finite(current.prefill_tok_s) &&
              ` · ${current.prefill_tok_s.toFixed(1)} prompt tokens/s`}
          </p>
          {concurrent ? (
            <ul
              aria-label="Live rates by model"
              className="mt-2 max-h-36 space-y-1 overflow-y-auto border-t pt-2 text-xs"
            >
              {active.map((model) => (
                <li
                  key={model.id}
                  className="flex items-baseline justify-between gap-2"
                >
                  <a
                    className="min-w-0 truncate underline underline-offset-2"
                    href={`#/deployments/${model.id}`}
                    title={model.name}
                  >
                    {model.name}
                  </a>
                  <span className="shrink-0 tabular-nums">
                    {liveTokenRate(perModel.get(model.id))}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 h-9 truncate border-t pt-2 text-xs text-muted-foreground">
              {sample && (current || lastRate) ? (
                <>
                  {current ? 'Current response' : `Last response: ${lastRate}`}
                  {measuredModel && (
                    <>
                      {' · '}
                      <a
                        className="underline underline-offset-2"
                        href={`#/deployments/${measuredModel.id}`}
                        title={measuredModel.name}
                      >
                        {measuredModel.name}
                      </a>
                    </>
                  )}
                  {!current && (
                    <>
                      {' · '}
                      <time
                        dateTime={new Date(sample.ts * 1000).toISOString()}
                        title={timestamp(sample.ts)}
                      >
                        {new Date(sample.ts * 1000).toLocaleTimeString(
                          undefined,
                          {
                            hour: 'numeric',
                            minute: '2-digit',
                          },
                        )}
                      </time>
                    </>
                  )}
                </>
              ) : (
                'No measured response yet'
              )}
            </p>
          )}
        </div>
        <div className="min-w-0 p-4">
          <p className="mb-3 min-h-4 text-xs text-muted-foreground">
            {hostCurrent
              ? 'Current hardware readings'
              : host.ts
                ? 'Last hardware readings · updating automatically'
                : 'Gathering hardware readings…'}
          </p>
          <div className="grid grid-cols-2 gap-x-5 gap-y-4">
            <Reading label="CPU load" value={host.cpu_percent}>
              {finite(host.cpu_percent)
                ? percent(host.cpu_percent)
                : 'Not reported'}
            </Reading>
            <Reading
              label="System RAM"
              value={ramUsed}
              max={host.ram_total_mib}
            >
              {capacity(ramUsed, host.ram_total_mib)}
            </Reading>
            {hostCurrent && !host.gpus?.length && (
              <p className="col-span-2 text-xs text-muted-foreground">
                No GPU readings reported
              </p>
            )}
            {host.gpus?.map((gpu) => {
              const label =
                (host.gpus?.length ?? 0) > 1 ? `GPU ${gpu.index}` : 'GPU';
              return (
                <div
                  className="col-span-2 grid grid-cols-2 gap-x-5 gap-y-1"
                  key={gpu.index}
                >
                  <Reading label={`${label} load`} value={gpu.utilization}>
                    {finite(gpu.utilization)
                      ? percent(gpu.utilization)
                      : 'Not reported'}
                    {finite(gpu.temperature) && (
                      <span className="text-xs text-muted-foreground">
                        {' '}
                        · {temperature(gpu.temperature)}
                      </span>
                    )}
                  </Reading>
                  <Reading
                    label={`${label} VRAM used`}
                    value={gpu.used_mib}
                    max={gpu.total_mib}
                  >
                    {capacity(gpu.used_mib, gpu.total_mib)}
                  </Reading>
                </div>
              );
            })}
          </div>
          {Boolean(host.gpus?.length) && (
            <p className="mt-3 text-xs text-muted-foreground">
              VRAM used is the whole-device total, not model placement.
            </p>
          )}
        </div>
        <OverviewPlacement
          deployments={status.deployments}
          delayed={metricsDelayed}
        />
      </Card>
    </section>
  );
}
