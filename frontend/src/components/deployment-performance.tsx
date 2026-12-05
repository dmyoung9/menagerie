import { useEffect, useState } from 'react';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from '@/components/ui/card';
import { TrendChart } from './charts/trend-chart';
import { TimeWindow } from './charts/telemetry-series';
import { memory, percent, finite, tokenRate } from '@/lib/formatters';
import { readApi, message } from '@/ui';
import { array } from '@/decode';
import { host, requestThroughput } from '@/contracts';
import type { Deployment, HostSnapshot, RequestThroughput } from '@/types';

export function DeploymentPerformance({
  deployment,
  showModelName = false,
}: {
  deployment: Deployment;
  showModelName?: boolean;
}) {
  const [minutes, setMinutes] = useState(1440),
    [samples, setSamples] = useState<HostSnapshot[]>([]),
    [requests, setRequests] = useState<RequestThroughput[]>([]),
    [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    const base = `/api/deployments/${encodeURIComponent(deployment.id)}`;
    const hours = Math.max(1, Math.ceil(minutes / 60));
    const load = async () => {
      const [process, throughput] = await Promise.allSettled([
        readApi(`${base}/performance?hours=${hours}`, array(host)),
        readApi(`${base}/throughput?hours=${hours}`, array(requestThroughput)),
      ]);
      if (!alive) return;
      if (process.status === 'fulfilled') setSamples(process.value);
      if (throughput.status === 'fulfilled') setRequests(throughput.value);
      setError(
        [process, throughput]
          .map((result) =>
            result.status === 'rejected' ? message(result.reason) : '',
          )
          .filter(Boolean)
          .join(' · '),
      );
    };
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [deployment.id, deployment.revision, minutes]);
  const throughputMetrics = [
    {
      label: 'Prefill throughput',
      field: 'prefill_tok_s',
      format: (v: unknown) =>
        finite(v) ? `${v.toFixed(1)} prompt tokens/s` : '—',
    },
    {
      label: 'Generation throughput',
      field: 'generation_tok_s',
      format: tokenRate,
    },
  ] as const;
  const processMetrics = [
    {
      label: 'Process RAM',
      value: (s: HostSnapshot) => s.deployments?.[deployment.id]?.rss_mib,
      format: memory,
    },
    {
      label: 'CPU activity',
      value: (s: HostSnapshot) => s.deployments?.[deployment.id]?.cpu_percent,
      format: percent,
      maximum: 100,
    },
  ];
  const cutoff = Date.now() / 1000 - minutes * 60;
  return (
    <Card className="mb-5 min-w-0">
      <CardHeader>
        <CardTitle>
          {showModelName ? `Performance · ${deployment.name}` : 'Performance'}
        </CardTitle>
        <CardDescription>
          Throughput shows up to 300 recent requests with runtime-reported
          timings for this model. Process charts show retained runs of the
          current configuration.
        </CardDescription>
        <TimeWindow minutes={minutes} change={setMinutes} />
      </CardHeader>
      <CardContent>
        {error && <p role="alert">{error}</p>}
        <div className="resource-grid">
          {throughputMetrics.map((m) => (
            <TrendChart
              discrete
              key={m.label}
              label={m.label}
              format={m.format}
              points={requests
                .filter((row) => row.ts >= cutoff && row[m.field] != null)
                .map((row) => ({ ts: row.ts, value: row[m.field] }))}
              lines={[
                { key: 'value', label: m.label, color: 'var(--chart-1)' },
              ]}
            />
          ))}
          {processMetrics.map((m) => (
            <TrendChart
              interval={Math.max(2, (minutes * 60) / 500)}
              key={m.label}
              label={m.label}
              format={m.format}
              maximum={m.maximum}
              points={samples
                .filter((s) => s.ts! >= cutoff)
                .map((s) => ({
                  ts: s.ts!,
                  value: m.value(s) ?? null,
                  run: s.deployments?.[deployment.id]?.session_id ?? null,
                }))}
              lines={[
                { key: 'value', label: m.label, color: 'var(--chart-1)' },
              ]}
            />
          ))}
        </div>
        <a
          href={`#/settings/history/runs/${deployment.profile_snapshot?.artifact_id || ''}`}
        >
          View individual runs
        </a>
      </CardContent>
    </Card>
  );
}
