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
import type { AppStatus } from './types';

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
    <dl className="flex min-w-0 flex-col gap-1.5">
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

export function OverviewLive({
  status,
  metricsDelayed,
}: {
  status: AppStatus;
  metricsDelayed: boolean;
}) {
  const { host } = status;
  const current = metricsDelayed ? null : status.current_request_throughput;
  const sample = current ?? status.latest_request_throughput;
  const hostCurrent = Boolean(host.ts && !host.stale && !metricsDelayed);
  const active = status.deployments.filter(
    (model) => (model.inflight ?? 0) > 0,
  );
  const requestCount = active.reduce(
    (count, model) => count + (model.inflight ?? 0),
    0,
  );
  const measuredModel = status.deployments.find(
    (model) => model.id === sample?.deployment_id,
  );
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
            {sample?.generation_tok_s != null &&
            (!current || sample.generation_tok_s > 0)
              ? tokenRate(sample.generation_tok_s)
              : sample?.prefill_tok_s != null
                ? `${sample.prefill_tok_s.toFixed(1)} prompt tokens/s`
                : 'No measurements yet'}
          </p>
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {sample ? (
              <>
                {current ? 'Current response' : 'Last measured response'}
                {measuredModel && (
                  <>
                    {' · '}
                    <a
                      className="underline underline-offset-2"
                      href={`#/deployments/${measuredModel.id}`}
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
                        { hour: 'numeric', minute: '2-digit' },
                      )}
                    </time>
                  </>
                )}
              </>
            ) : (
              'Updates when an engine reports response timings.'
            )}
          </p>
          {sample?.generation_tok_s != null &&
            (!current || sample.generation_tok_s > 0) &&
            sample.prefill_tok_s != null && (
              <p className="mt-1 text-xs text-muted-foreground">
                {sample.prefill_tok_s.toFixed(1)} prompt tokens/s
              </p>
            )}
          {!metricsDelayed && (
            <p className="mt-2 break-words text-xs font-medium">
              {requestCount > 0
                ? `${requestCount} active request${requestCount === 1 ? '' : 's'} · ${active.map((model) => model.name).join(', ')}`
                : 'No active requests'}
              {status.queue > 0 && ` · ${status.queue} queued`}
            </p>
          )}
        </div>
        <div className="min-w-0 p-4">
          {!hostCurrent && (
            <p className="mb-3 text-xs text-muted-foreground">
              {host.ts
                ? 'Last hardware readings · updating automatically'
                : 'Gathering hardware readings…'}
            </p>
          )}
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
                    label={`${label} memory`}
                    value={gpu.used_mib}
                    max={gpu.total_mib}
                  >
                    {capacity(gpu.used_mib, gpu.total_mib)}
                  </Reading>
                </div>
              );
            })}
          </div>
        </div>
      </Card>
    </section>
  );
}
