import { MakeRoom } from './make-room';
import {
  Box,
  MessageSquare,
  Network,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { InfoChip, StatusBadge } from '@/components/label-patterns';
import { buttonVariants } from '@/components/ui/button';
import { EngineGlyph } from '@/components/engine-glyph';
import { deploymentPresentation } from '@/deployment-presentation';
import type { Runtime, ServingDeployment } from '@/types';
import { Status, state } from '@/ui';

const sampleCount = 16;
type Points = Record<string, number[]>;
function parallelism(unit: ServingDeployment) {
  const values = unit.members.map(
    (member) => (member.profile_snapshot?.config ?? member.config)?.parallel,
  );
  if (
    !values.length ||
    !values.every(
      (v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0,
    )
  )
    return null;
  const lo = Math.min(...values),
    hi = Math.max(...values);
  return lo === hi ? String(lo) : `${lo}–${hi}`;
}

const metricIcons = {
  deployments: Server,
  runtimes: Network,
  'loaded-models': Box,
  'parallel-requests': MessageSquare,
} as const;

export function EngineStat({
  label,
  children,
  metric,
}: {
  label: string;
  children: ReactNode;
  metric: keyof typeof metricIcons;
}) {
  const Icon = metricIcons[metric];
  return (
    <span title={label} role="img" aria-label={label} data-metric={metric}>
      <Icon aria-hidden="true" />
      <span aria-hidden="true">{children}</span>
    </span>
  );
}

function RuntimePulse({
  points,
  current,
}: {
  points?: number[];
  current: number;
}) {
  const measurements = points?.length ? points : [current];
  const max = Math.max(1, ...measurements);
  const values = measurements.map((n, i) => {
    const x = 198 - (measurements.length - 1 - i) * (196 / (sampleCount - 1));
    return { x, y: 18 - (n / max) * 15 };
  });
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border bg-background/55 px-2 py-1 text-xs text-muted-foreground">
      <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
        <MessageSquare
          aria-hidden="true"
          className="size-3.5 text-fuchsia-800 dark:text-fuchsia-300"
        />
        <strong className="text-foreground">{current}</strong> active
      </span>
      <svg
        className="block h-5 min-w-12 flex-1 text-emerald-500 dark:text-emerald-300"
        viewBox="0 0 200 20"
        preserveAspectRatio="none"
        role="img"
        aria-label="Recent active requests on this runtime"
      >
        <line x1="0" y1="19" x2="200" y2="19" className="stroke-border" />
        {values.length === 1 ? (
          <circle cx={values[0].x} cy={values[0].y} r="2" fill="currentColor" />
        ) : (
          <polyline
            points={values.map(({ x, y }) => `${x},${y}`).join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>
    </div>
  );
}

export function EngineRuntimeCards({
  engine,
  units,
  delayed,
}: {
  engine: Runtime;
  units: ServingDeployment[];
  delayed: boolean;
}) {
  // Use the existing status feed, not one network subscription per runtime.
  // Keep only a few short-lived, per-runtime activity samples in this view.
  const [points, setPoints] = useState<Points>({});
  const snapshot = JSON.stringify(
    delayed ? [] : units.map((unit) => [unit.id, unit.inflight ?? 0]),
  );
  useEffect(() => {
    const readings = JSON.parse(snapshot) as [string, number][];
    const hasActivity = readings.some(([, count]) => count > 0);
    const append = () => {
      if (document.visibilityState === 'hidden') return;
      setPoints((previous) =>
        !hasActivity && !Object.keys(previous).length
          ? previous
          : Object.fromEntries(
              (hasActivity ? readings : []).map(([id, count]) => [
                id,
                [...(previous[id] ?? []), count].slice(-sampleCount),
              ]),
            ),
      );
    };
    // Run on the next frame, and sample steady counts even if the status
    // feed did not change between polls.
    const immediate = window.setTimeout(append, 0);
    const interval = hasActivity ? window.setInterval(append, 2000) : undefined;
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(interval);
    };
  }, [snapshot]);

  if (!units.length) {
    return (
      <p className="rounded-lg border p-4 text-sm text-muted-foreground">
        No runtimes use this build yet.
      </p>
    );
  }
  return (
    <MakeRoom
      className="catalog-grid"
      surface="grid"
      order={units.map(({ id }) => id)}
    >
      {units.map((unit) => {
        const available = unit.inflight ?? 0;
        const owner = unit.multi_model ? unit : undefined;
        const memory = unit.members.map(
          (member) => deploymentPresentation(member, owner).memory,
        );
        const resident = memory.filter((value) => value === 'Loaded').length;
        const unknown = memory.filter(
          (value) => value === 'Not reported',
        ).length;
        const parallel = parallelism(unit);
        const path = `#/deployments/${encodeURIComponent(unit.id)}`;
        return (
          <article
            key={unit.id}
            data-make-room-item={unit.id}
            className="discover-result"
            aria-label={unit.name + ' runtime'}
            data-engine-runtime-card=""
          >
            <div className="model-tile-heading discover-result-heading">
              <EngineGlyph
                identity={[
                  engine.name,
                  engine.fork_url,
                  engine.managed?.recipe_id,
                ].join(' ')}
              />
              <div className="model-tile-identity">
                <p className="model-tile-source break-words text-xs">
                  {engine.name}
                </p>
                <h3 className="model-tile-title">
                  <a href={path}>{unit.name}</a>
                </h3>
              </div>
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {unit.enabled &&
              unit.state === 'READY' &&
              unit.lifecycle?.runtime === 'running' ? (
                <StatusBadge tone="success">Running</StatusBadge>
              ) : (
                <Status value={state(unit)} />
              )}
              <InfoChip>{unit.multi_model ? 'Shared' : 'Dedicated'}</InfoChip>
            </div>
            <p className="break-words text-xs text-muted-foreground">
              {unit.members.length
                ? unit.members.map((model) => model.name).join(' · ')
                : 'No deployments assigned'}
            </p>
            {!delayed && available > 0 && (
              <RuntimePulse points={points[unit.id]} current={available} />
            )}
            {delayed && (
              <p className="text-xs text-muted-foreground">
                Runtime status is updating
              </p>
            )}
            <div className="discover-result-footer flex-wrap">
              <div className="discover-result-metrics engine-metrics">
                <EngineStat
                  label={`${unit.members.length} deployments`}
                  metric="deployments"
                >
                  {unit.members.length}
                </EngineStat>
                {!delayed && (
                  <EngineStat
                    label={`${resident} loaded model${resident === 1 ? '' : 's'}${unknown ? `; ${unknown} unknown` : ''}`}
                    metric="loaded-models"
                  >
                    {resident}
                    {unknown ? ' + ?' : ''}
                  </EngineStat>
                )}
                {parallel && (
                  <EngineStat
                    label={`${parallel} configured parallel requests per model`}
                    metric="parallel-requests"
                  >
                    {parallel}
                  </EngineStat>
                )}
              </div>
              <a
                className={buttonVariants({
                  variant: 'outline',
                  className: 'ml-auto',
                })}
                href={path + '/configuration'}
              >
                <SlidersHorizontal aria-hidden="true" /> Settings
              </a>
            </div>
          </article>
        );
      })}
    </MakeRoom>
  );
}
