import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardTitle,
} from '@/components/ui/card';
import { timestamp } from '@/lib/formatters';
import { deploymentThroughput } from '../contracts';
import type { DeploymentThroughput } from '../types';
import { api, readApi } from '../ui';

const positive = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

function DecodeTrend({
  snapshot,
  delayed,
}: {
  snapshot: DeploymentThroughput | undefined;
  delayed: boolean;
}) {
  const data = snapshot?.trend.filter((p) => positive(p.rate)) ?? [];
  const ceiling = Math.max(1, ...data.map((point) => point.rate));
  const left = (snapshot?.sampled_at ?? 0) - 60;
  const points = data.map((point) => ({
    ...point,
    x: 5 + (Math.max(0, Math.min(60, point.ts - left)) / 60) * 290,
    y: 52 - (point.rate / ceiling) * 42,
  }));
  const segments: (typeof points)[] = [];
  for (const p of points) {
    const series = segments.at(-1);
    if (series?.at(-1)?.segment === p.segment) series.push(p);
    else segments.push([p]);
  }
  return (
    <div className="min-w-0 md:border-l md:pl-4">
      <p className="mb-1 text-xs font-medium text-muted-foreground">
        {delayed ? 'Last trend · reconnecting' : 'Recent output speed'}
      </p>
      {points.length ? (
        <>
          <svg
            viewBox="0 0 300 58"
            className="block h-15 w-full text-emerald-400"
            preserveAspectRatio="none"
            role="img"
            aria-label={
              'Measured decode rates in the last 60 seconds, peak ' +
              ceiling.toFixed(1) +
              ' output tokens per second'
            }
          >
            {[10, 31, 52].map((y) => (
              <line
                key={y}
                x1={5}
                x2={295}
                y1={y}
                y2={y}
                className="stroke-border"
              />
            ))}
            {segments.map((segment) =>
              segment.length === 1 ? (
                <circle
                  key={segment[0].segment}
                  cx={segment[0].x}
                  cy={segment[0].y}
                  r={2}
                  fill="currentColor"
                />
              ) : (
                <polyline
                  key={segment[0].segment}
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={segment
                    .map(({ x, y }) => x.toFixed(2) + ',' + y.toFixed(2))
                    .join(' ')}
                />
              ),
            )}
          </svg>
          <div className="flex justify-between text-[10px] text-muted-foreground">
            <span>60 seconds ago</span>
            <span>Now</span>
          </div>
        </>
      ) : (
        <p className="flex min-h-[4.7rem] items-center text-xs text-muted-foreground">
          No decode readings in the last minute.
        </p>
      )}
    </div>
  );
}

export function DeploymentThroughputCard({
  deploymentId,
}: {
  deploymentId: string;
}) {
  const [snapshot, setSnapshot] = useState<DeploymentThroughput>();
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const value = await readApi(
          '/api/deployments/' +
            encodeURIComponent(deploymentId) +
            '/throughput/current',
          deploymentThroughput,
          undefined,
          (path) =>
            api(
              path,
              undefined,
              AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
            ),
        );
        if (active) {
          setSnapshot(value);
          setDelayed(false);
        }
      } catch {
        if (active) setDelayed(true);
      } finally {
        if (active) timer = setTimeout(poll, 2000);
      }
    };
    void poll();
    return () => {
      active = false;
      controller.abort();
      clearTimeout(timer);
    };
  }, [deploymentId]);

  const active = !delayed && (snapshot?.inflight ?? 0) > 0;
  const current =
    active && snapshot?.current?.deployment_id === deploymentId
      ? snapshot.current
      : null;
  const last =
    snapshot?.last?.deployment_id === deploymentId ? snapshot.last : null;
  const output = current?.generation_tok_s;
  const prompt = current?.prefill_tok_s;
  const state = delayed
    ? 'Updating'
    : snapshot === undefined
      ? 'Loading'
      : !active
        ? 'Idle'
        : positive(output)
          ? 'Generating'
          : positive(prompt)
            ? 'Processing prompt'
            : 'Request active';
  const keepHistory =
    !active &&
    last &&
    (positive(last.generation_tok_s) || positive(last.prefill_tok_s));

  return (
    <section aria-label="Token throughput" className="mb-5">
      <Card className="gap-0 p-4 sm:p-5">
        <CardContent className="space-y-3 p-0">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <CardTitle>Token throughput</CardTitle>
              <CardDescription className="mt-1">
                This deployment only
              </CardDescription>
            </div>
            <Badge variant={active ? 'secondary' : 'outline'}>{state}</Badge>
          </div>
          <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
            <div className="min-h-[6.5rem] min-w-0">
              <p className="text-xs font-medium text-muted-foreground">
                Live output speed
              </p>
              <p className="mt-1 font-heading text-3xl font-semibold tabular-nums">
                <span>{positive(output) ? output.toFixed(1) : '—'}</span>
                {positive(output) && (
                  <span className="ml-1.5 text-xs font-normal text-muted-foreground">
                    output tok/s
                  </span>
                )}
              </p>
              {positive(prompt) && (
                <p className="mt-1 text-xs">
                  <strong>{prompt.toFixed(1)}</strong> prompt tok/s{' '}
                  <span className="text-muted-foreground">
                    · current request
                  </span>
                </p>
              )}
              {active && !positive(prompt) && !positive(output) && (
                <p className="mt-1 text-xs text-muted-foreground">
                  Waiting for a live rate.
                </p>
              )}
              {keepHistory && (
                <div className="mt-2 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">
                    Last measured response
                  </span>
                  {' · '}
                  {positive(last.generation_tok_s)
                    ? last.generation_tok_s.toFixed(1) + ' output tok/s'
                    : ''}
                  {positive(last.generation_tok_s) &&
                  positive(last.prefill_tok_s)
                    ? ' · '
                    : ''}
                  {positive(last.prefill_tok_s)
                    ? last.prefill_tok_s.toFixed(1) + ' prompt tok/s'
                    : ''}
                  {' · '}
                  <time
                    dateTime={new Date(last.ts * 1000).toISOString()}
                    title={timestamp(last.ts)}
                  >
                    {new Date(last.ts * 1000).toLocaleTimeString(undefined, {
                      hour: 'numeric',
                      minute: '2-digit',
                    })}
                  </time>
                </div>
              )}
            </div>
            <DecodeTrend snapshot={snapshot} delayed={delayed} />
          </div>
          <div className="flex flex-wrap justify-between gap-2 border-t pt-2 text-xs text-muted-foreground">
            <span>
              {delayed
                ? 'Live readings temporarily unavailable'
                : !snapshot
                  ? 'Getting current activity'
                  : active
                    ? snapshot.inflight +
                      ' active request' +
                      (snapshot.inflight === 1 ? '' : 's')
                    : 'No active requests'}
            </span>
            <a
              className="inline-flex items-center gap-1 underline-offset-4 hover:underline"
              href={'#/deployments/' + deploymentId + '/activity'}
            >
              View activity <ArrowUpRight size={13} aria-hidden />
            </a>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
