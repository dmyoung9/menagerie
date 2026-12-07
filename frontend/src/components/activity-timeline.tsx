import { ChevronRight } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { DownloadStop } from '@/components/download-stop';
import { OperationProgress } from '@/components/operation-progress';
import {
  activityEntries,
  activityOutcome,
  activityOutcomes,
  activitySections,
  activityType,
  activityTypes,
  type ActivityEntry,
} from '@/lib/activity';
import { date, eventText, Status } from '@/ui';
import type { Deployment, Job, OperationEvent } from '@/types';

const expansionKey = 'menagerie:activity-expanded';
const tones: Record<keyof typeof activityTypes, string> = {
  download: 'bg-blue-700 text-white',
  engine: 'bg-violet-700 text-white',
  'local-model': 'bg-teal-700 text-white',
  deployment: 'bg-indigo-700 text-white',
  system: 'bg-secondary text-secondary-foreground',
};

function initialExpanded() {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(expansionKey) || '[]',
    );
    if (Array.isArray(value)) {
      return new Set(
        value.filter((id): id is string => typeof id === 'string').slice(-50),
      );
    }
  } catch {
    // The timeline should still work when browser storage is unavailable.
  }
  return new Set<string>();
}

export function ActivityTimeline({
  events,
  deployments,
  jobs,
  refresh,
}: {
  events: OperationEvent[];
  deployments: Deployment[];
  jobs: Job[];
  refresh: () => void;
}) {
  const [type, setType] = useState('');
  const [outcome, setOutcome] = useState('');
  const [expanded, setExpanded] = useState(initialExpanded);
  const entries = useMemo(
    () => activityEntries(events, deployments, jobs),
    [events, deployments, jobs],
  );
  const visible = entries.filter(
    (entry) =>
      (!type || activityType(entry) === type) &&
      (!outcome || activityOutcome(entry) === outcome),
  );
  const filtersOn = !!(type || outcome);

  function toggle(id: string) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    const kept = [...next].slice(-50);
    setExpanded(new Set(kept));
    try {
      sessionStorage.setItem(expansionKey, JSON.stringify(kept));
    } catch {
      // Keep the current page usable if preferences can't be saved.
    }
  }

  return (
    <section aria-label="Activity timeline" className="min-w-0">
      <div className="flex flex-wrap items-end gap-3 border-b px-4 py-3">
        <label className="min-w-32 grow space-y-1 sm:grow-0">
          <span className="text-xs font-medium">Type</span>
          <NativeSelect value={type} onChange={(e) => setType(e.target.value)}>
            <NativeSelectOption value="">All types</NativeSelectOption>
            {Object.entries(activityTypes).map(([key, label]) => (
              <NativeSelectOption key={key} value={key}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="min-w-32 grow space-y-1 sm:grow-0">
          <span className="text-xs font-medium">Outcome</span>
          <NativeSelect
            value={outcome}
            onChange={(e) => setOutcome(e.target.value)}
          >
            <NativeSelectOption value="">All outcomes</NativeSelectOption>
            {Object.entries(activityOutcomes).map(([key, label]) => (
              <NativeSelectOption key={key} value={key}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        {filtersOn && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setType('');
              setOutcome('');
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      <div className="p-4">
        <div className="event-feed space-y-5">
          {!visible.length && (
            <p className="text-sm text-muted-foreground">
              {filtersOn
                ? 'No activity matches these filters.'
                : 'No recent activity yet.'}
            </p>
          )}
          {activitySections(visible).map(({ id, title, entries: rows }) => (
            <section key={id} aria-label={title} className="space-y-2">
              <h2 className="text-xs font-semibold text-muted-foreground">
                {title}
              </h2>
              <ol className="divide-y rounded-lg border">
                {rows.map((entry) => (
                  <TimelineRow
                    key={entry.id}
                    entry={entry}
                    deployments={deployments}
                    open={expanded.has(entry.id)}
                    toggle={() => toggle(entry.id)}
                    refresh={refresh}
                  />
                ))}
              </ol>
            </section>
          ))}
        </div>
      </div>
    </section>
  );
}

function TimelineRow({
  entry,
  deployments,
  open,
  toggle,
  refresh,
}: {
  entry: ActivityEntry;
  deployments: Deployment[];
  open: boolean;
  toggle: () => void;
  refresh: () => void;
}) {
  const detailsId = useId();
  const type = activityType(entry);
  const observed = entry.steps.filter((step) => step.kind !== 'job');
  const detail = entry.detail !== entry.job?.error ? entry.detail : undefined;
  const hasDetails = observed.length > 0 || (!!entry.job && !!detail);
  return (
    <li className="min-w-0 space-y-3 px-3 py-3 sm:px-4">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Badge className={tones[type]}>{activityTypes[type]}</Badge>
        <Status value={entry.state === 'FAILED' ? 'Errored' : entry.state} />
        <time
          className="ml-auto text-xs text-muted-foreground tabular-nums"
          dateTime={new Date(entry.ts * 1000).toISOString()}
        >
          {date(entry.ts)}
        </time>
      </div>
      <div className="min-w-0">
        <h3 className="font-medium [overflow-wrap:anywhere]">{entry.title}</h3>
        {entry.job ? (
          <OperationProgress job={entry.job} />
        ) : entry.detail ? (
          <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {entry.detail}
          </p>
        ) : null}
      </div>
      {(hasDetails || entry.job || entry.links.length > 0) && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {hasDetails && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-controls={detailsId}
              aria-expanded={open}
              onClick={toggle}
            >
              <ChevronRight
                className={open ? 'rotate-90' : undefined}
                aria-hidden="true"
              />
              {open
                ? 'Hide details'
                : observed.length > 0
                  ? `Show steps (${observed.length})`
                  : 'Show details'}
            </Button>
          )}
          {entry.job && <DownloadStop job={entry.job} refresh={refresh} />}
          {entry.links.map((link) => (
            <a
              key={link.href}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              href={link.href}
            >
              {link.label === 'Downloads' &&
              ['FAILED', 'CANCELLED'].includes(entry.state)
                ? 'Review download'
                : link.label}
            </a>
          ))}
        </div>
      )}
      {hasDetails && (
        <div
          id={detailsId}
          hidden={!open}
          className="min-w-0 space-y-2 rounded-md bg-muted/35 p-3"
        >
          {open && detail && (
            <p className="text-xs [overflow-wrap:anywhere]">{detail}</p>
          )}
          {open && observed.length > 0 && (
            <ol aria-label="Observed steps" className="divide-y border-l pl-3">
              {observed.map((step) => (
                <li
                  key={step.seq}
                  className="flex flex-wrap items-start gap-x-2 gap-y-1 py-2 text-xs"
                >
                  <span className="min-w-0 grow [overflow-wrap:anywhere]">
                    {eventText(step, deployments)}
                  </span>
                  <time
                    className="text-muted-foreground tabular-nums"
                    dateTime={new Date(step.ts * 1000).toISOString()}
                  >
                    {date(step.ts)}
                  </time>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </li>
  );
}
