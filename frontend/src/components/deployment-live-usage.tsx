import { Card, CardContent } from '@/components/ui/card';
import { finite, memory, percent } from '@/lib/formatters';
import { active, telemetryStale } from '@/ui';
import type { Deployment, DeploymentSet, HostSnapshot } from '@/types';

export function DeploymentLiveUsage({
  deployment,
  pool,
  host,
  delayed,
}: {
  deployment?: Deployment;
  pool?: DeploymentSet;
  host: HostSnapshot;
  delayed?: boolean;
}) {
  // The collector assigns a native router's process tree to its lead member.
  // A sibling's route must still read that one shared sample.
  const shared = pool?.engine_pool === true;
  const measured = shared ? pool.members[0] : deployment;
  const sample = measured && host.deployments?.[measured.id];
  const running = Boolean(measured && active(measured));
  const usage =
    running &&
    sample &&
    (!measured?.session_id ||
      !sample.session_id ||
      measured.session_id === sample.session_id)
      ? sample
      : undefined;
  const stale =
    host.process_sample_ts === undefined
      ? delayed || telemetryStale(host)
      : telemetryStale({ ts: host.process_sample_ts });
  const hasReading =
    usage &&
    [usage.rss_mib, usage.gpu_mib, usage.cpu_percent].some(
      (v) => finite(v) && v >= 0,
    );
  const label = shared ? 'Shared router usage' : 'Deployment usage';
  const status = !running
    ? 'Not running'
    : !hasReading
      ? 'No readings yet'
      : stale
        ? 'Last readings · updating automatically'
        : 'Live';
  const readings = [
    { label: 'RAM used', value: usage?.rss_mib, format: memory },
    { label: 'VRAM used', value: usage?.gpu_mib, format: memory },
    { label: 'CPU', value: usage?.cpu_percent, format: percent },
  ];
  return (
    <section aria-label={label} className="mb-5">
      <Card className="gap-0 p-4 sm:p-5">
        <CardContent className="flex min-w-0 flex-col gap-3 p-0">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h2 className="text-base font-semibold">{label}</h2>
            <span className="text-xs text-muted-foreground">{status}</span>
          </div>
          <dl className="grid grid-cols-3 gap-3 tabular-nums">
            {readings.map(({ label, value, format }) => (
              <div key={label} className="min-w-0">
                <dt className="text-xs font-medium text-muted-foreground">
                  {label}
                </dt>
                <dd className="mt-1 text-base font-semibold sm:text-lg">
                  {finite(value) && value >= 0 ? format(value) : '—'}
                </dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-muted-foreground">
            {shared ? 'Shared process totals.' : 'Runtime process totals.'}{' '}
            Usage does not show where weights or cache are placed. CPU: 100% is
            one logical core.
          </p>
        </CardContent>
      </Card>
    </section>
  );
}
