import {
  Activity,
  Box,
  ChevronRight,
  Cpu,
  Download,
  Server,
} from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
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
import { eventText } from '@/ui';
import type { Deployment, Job, OperationEvent } from '@/types';

const expansionKey = 'menagerie:activity-expanded';
const icons = {
  download: Download,
  engine: Cpu,
  'local-model': Box,
  deployment: Server,
  system: Activity,
} as const;
const typeFilters = [
  ['', 'All activity'],
  ['models', 'Models'],
  ['engine', 'Engines'],
  ['deployment', 'Deployments'],
  ['system', 'System'],
] as const;
const shortTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});
const resultLabels = {
  active: '',
  success: 'Done',
  cancelled: 'Cancelled',
  failed: 'Needs attention',
  recorded: '',
} as const;
const stateSteps: Record<string, string> = {
  VALIDATING: 'Validating',
  QUEUED: 'Queued',
  STARTING: 'Starting',
  LOADING: 'Loading',
  READY: 'Ready',
  STOPPING: 'Stopping',
  STOPPED: 'Stopped',
  FAILED: 'Failed',
  DEGRADED: 'Degraded',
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
      (!type ||
        activityType(entry) === type ||
        (type === 'models' &&
          ['download', 'local-model'].includes(activityType(entry)))) &&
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
      <p className="mb-4 text-sm text-muted-foreground">
        What’s running, what finished, and what needs attention.
      </p>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label="Activity type"
          className="flex flex-wrap items-center gap-2"
        >
          {typeFilters.map(([id, label]) => (
            <Button
              key={id}
              type="button"
              size="sm"
              variant={type === id ? 'default' : 'outline'}
              aria-pressed={type === id}
              onClick={() => setType(id)}
            >
              {label}
            </Button>
          ))}
        </div>
        <label className="min-w-32 grow sm:ms-auto sm:grow-0">
          <span className="sr-only">Outcome</span>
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
      <div className="mb-5">
        <div className="space-y-5">
          {!visible.length && (
            <p className="text-sm text-muted-foreground">
              {filtersOn
                ? 'No activity matches these filters.'
                : 'No recent activity yet.'}
            </p>
          )}
          {activitySections(visible).map(({ id, title, entries: rows }) => (
            <section key={id} aria-label={title} className="space-y-2">
              <h2 className="font-heading text-lg font-semibold">{title}</h2>
              <ol className="relative space-y-2 before:absolute before:inset-y-4 before:start-[0.875rem] before:w-px before:bg-border sm:before:start-4">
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
  const Icon = icons[type];
  const outcome = activityOutcome(entry);
  const observed = entry.steps.filter(
    (step) =>
      step.kind === 'state' || (entry.steps.length > 1 && step.kind !== 'job'),
  );
  const problem =
    entry.job?.error || (outcome === 'failed' ? entry.detail : undefined);
  const note = !problem && !entry.job ? entry.detail : undefined;
  const hasDetails = observed.length > 0 || !!problem;
  const summary = resultLabels[outcome];
  const active = outcome === 'active';
  // Prefer the recorded run link over the generic destination, without
  // swallowing separately named actions.
  const links = new Map<string, ActivityEntry['links'][number]>();
  for (const link of entry.links) {
    const previous = links.get(link.label);
    if (
      !previous ||
      (!previous.href.includes('run=') && link.href.includes('run='))
    )
      links.set(link.label, link);
  }
  return (
    <li className="relative grid min-w-0 grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 sm:grid-cols-[2rem_minmax(0,1fr)] sm:gap-3">
      <span
        title={activityTypes[type]}
        className={`relative mt-2 grid size-7 place-items-center rounded-md sm:size-8 ${active ? 'bg-primary/15 text-card-foreground dark:text-sidebar-primary' : 'bg-secondary text-muted-foreground'}`}
      >
        <Icon className="size-4" aria-hidden="true" />
        <span className="sr-only">{activityTypes[type]}</span>
      </span>
      <div className="min-w-0 rounded-lg border bg-card px-3 py-2.5 text-xs text-card-foreground sm:px-4">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <h3 className="min-w-0 font-heading text-sm font-semibold [overflow-wrap:anywhere] sm:text-base">
            {entry.title}
          </h3>
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            <time dateTime={new Date(entry.ts * 1000).toISOString()}>
              {shortTime.format(entry.ts * 1000)}
            </time>
            {summary && (
              <span
                className={
                  outcome === 'failed' ? 'text-destructive' : undefined
                }
              >
                · {summary}
              </span>
            )}
          </span>
        </div>
        {active && entry.job ? (
          <OperationProgress job={entry.job} compact showTransferRate />
        ) : null}
        {!active &&
          entry.job?.progress &&
          !problem &&
          !['Complete', 'Done'].includes(entry.job.progress) && (
            <p className="text-muted-foreground [overflow-wrap:anywhere]">
              {entry.job.progress}
            </p>
          )}
        {note && (
          <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
            {note}
          </p>
        )}
        {hasDetails && (
          <div
            id={detailsId}
            hidden={!open}
            className="mt-2 min-w-0 space-y-2 border-t pt-2"
          >
            {problem && (
              <p className="text-destructive [overflow-wrap:anywhere]">
                {problem}
              </p>
            )}
            {observed.length > 0 && (
              <ol
                aria-label="Observed steps"
                className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground"
              >
                {observed.map((step, index) => {
                  const state = step.data?.to;
                  const label =
                    step.kind === 'state' && typeof state === 'string'
                      ? stateSteps[state] || eventText(step, deployments)
                      : eventText(step, deployments);
                  const current = active && index === observed.length - 1;
                  return (
                    <li
                      key={step.seq}
                      aria-current={current ? 'step' : undefined}
                      className={`flex min-w-0 items-baseline gap-1.5 ${current ? 'font-medium text-card-foreground' : ''}`}
                    >
                      <span
                        className="size-1.5 shrink-0 self-center rounded-full bg-current"
                        aria-hidden="true"
                      />
                      <span className="[overflow-wrap:anywhere]">{label}</span>
                      <time
                        className="sr-only"
                        dateTime={new Date(step.ts * 1000).toISOString()}
                      >
                        {shortTime.format(step.ts * 1000)}
                      </time>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        )}
        {(hasDetails || entry.job || links.size > 0) && (
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 empty:hidden">
            {hasDetails && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="-ms-2 text-card-foreground"
                aria-controls={detailsId}
                aria-expanded={open}
                onClick={toggle}
              >
                <ChevronRight
                  className={open ? 'rotate-90' : undefined}
                  aria-hidden="true"
                />
                {open
                  ? observed.length
                    ? 'Hide steps'
                    : 'Hide error'
                  : problem
                    ? 'View error'
                    : 'Show steps'}
              </Button>
            )}
            {entry.job && <DownloadStop job={entry.job} refresh={refresh} />}
            {[...links.values()].map((link) => (
              <a
                key={link.label}
                className={buttonVariants({ variant: 'ghost', size: 'sm' })}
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
      </div>
    </li>
  );
}
