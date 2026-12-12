import type { ReactNode } from 'react';
import {
  Activity,
  TriangleAlert,
  History,
  Box,
  Cpu,
  Download,
  FileText,
  FileBox,
  FileImage,
  File,
  Info,
  Ellipsis,
  MessageSquare,
  Settings2,
  Server,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { DownloadStop } from '@/components/download-stop';
import {
  jobResultObject,
  partiallyDownloaded,
  recordedDownloadFiles,
} from '@/lib/model-downloads';
import { OperationProgress } from '@/components/operation-progress';
import {
  activityEntries,
  activityOutcome,
  activityOutcomes,
  activitySections,
  activityType,
  activityTypes,
  activityWithGaps,
  type ActivityEntry,
} from '@/lib/activity';
import { eventText } from '@/ui';
import { eventsPath, go } from '@/navigation';
import { RequestEventFacts } from '@/components/request-history';
import { useRequestHistory } from '@/hooks/use-request-history';
import { useEventOrigins } from '@/hooks/use-event-origins';
import type { Deployment, HistoryRequest, Job, OperationEvent } from '@/types';
import { requestOutcome, requestOutcomes } from '@/lib/request-timeline';

const icons = {
  request: MessageSquare,
  download: Download,
  engine: Cpu,
  'local-model': Box,
  model: Box,
  deployment: Server,
  system: Activity,
} as const;
const typeColors = {
  request:
    '[--event-tint:color-mix(in_oklab,var(--color-fuchsia-500)_15%,transparent)] [--event-ink:var(--color-fuchsia-800)] dark:[--event-ink:var(--color-fuchsia-300)] text-[color:var(--event-ink)]',
  download:
    '[--event-tint:color-mix(in_oklab,var(--color-sky-500)_15%,transparent)] [--event-ink:var(--color-sky-800)] dark:[--event-ink:var(--color-sky-300)] text-[color:var(--event-ink)]',
  engine:
    '[--event-tint:color-mix(in_oklab,var(--color-violet-500)_15%,transparent)] [--event-ink:var(--color-violet-800)] dark:[--event-ink:var(--color-violet-300)] text-[color:var(--event-ink)]',
  'local-model':
    '[--event-tint:color-mix(in_oklab,var(--color-emerald-500)_15%,transparent)] [--event-ink:var(--color-emerald-800)] dark:[--event-ink:var(--color-emerald-300)] text-[color:var(--event-ink)]',
  model:
    '[--event-tint:color-mix(in_oklab,var(--color-emerald-500)_15%,transparent)] [--event-ink:var(--color-emerald-800)] dark:[--event-ink:var(--color-emerald-300)] text-[color:var(--event-ink)]',
  deployment:
    '[--event-tint:color-mix(in_oklab,var(--color-indigo-500)_15%,transparent)] [--event-ink:var(--color-indigo-800)] dark:[--event-ink:var(--color-indigo-300)] text-[color:var(--event-ink)]',
  system:
    '[--event-tint:color-mix(in_oklab,var(--color-cyan-500)_15%,transparent)] [--event-ink:var(--color-cyan-800)] dark:[--event-ink:var(--color-cyan-300)] text-[color:var(--event-ink)]',
};
const resultColors = {
  active: 'bg-sky-800 text-white',
  success: 'bg-emerald-800 text-white',
  cancelled: 'bg-amber-800 text-white',
  failed: 'bg-red-800 text-white',
  recorded: '',
};
const actionIcons: Record<string, typeof Info> = {
  Deployment: Server,
  'View creation event': History,
  Logs: FileText,
  Model: Box,
  Downloads: Download,
  'Host policy': Settings2,
  Samples: Activity,
};
const typeFilters = [
  ['', 'All activity'],
  ['request', 'Requests'],
  ['download', 'Downloads'],
  ['models', 'Models'],
  ['engine', 'Engines'],
  ['deployment', 'Deployments'],
  ['system', 'System'],
] as const;
type EventFilterType = Exclude<(typeof typeFilters)[number][0], ''>;

function filterTypeOf(entry: ActivityEntry): EventFilterType {
  const type = activityType(entry);
  return type === 'model' || type === 'local-model' ? 'models' : type;
}

const shortTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});
const stepTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});
const resultLabels = {
  active: 'In progress',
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

type ActivityProps = {
  events: OperationEvent[];
  deployments: Pick<Deployment, 'id' | 'name' | 'unit_id'>[];
  jobs?: Job[];
  refresh?: () => void;
  limit?: number;
  includeRequests?: boolean;
  requestDeploymentId?: string;
  requestMemberIds?: readonly string[];
  requestTimelinePath?: string;
  omitRequestSubject?: boolean;
  filters?: boolean;
  filterCategories?: readonly EventFilterType[];
  filterType?: string;
  filterOutcome?: string;
  request?: string;
  event?: string;
  origin?: string;
  scopeLabel?: string;
  renderDownloadActions?: (job: Job) => ReactNode;
};

const noJobs: Job[] = [];
export function ActivityTimeline(props: ActivityProps) {
  return props.includeRequests ? (
    <ActivityWithRequests {...props} />
  ) : (
    <Timeline {...props} />
  );
}

function ActivityWithRequests(props: ActivityProps) {
  const { rows, error, loaded } = useRequestHistory(
    props.requestDeploymentId,
    Boolean(props.limit),
  );
  const members = props.requestMemberIds;
  return (
    <Timeline
      {...props}
      requests={
        members
          ? rows.filter(
              (row) => row.deployment_id && members.includes(row.deployment_id),
            )
          : rows
      }
      requestError={error}
      requestsLoaded={loaded}
    />
  );
}

function Timeline({
  events,
  deployments,
  jobs = noJobs,
  refresh = () => {},
  limit,
  filters = false,
  filterCategories,
  filterType,
  filterOutcome,
  event,
  origin,
  scopeLabel,
  renderDownloadActions,
  requestTimelinePath,
  omitRequestSubject,
  requests,
  requestError,
  requestsLoaded,
  request,
}: ActivityProps & {
  requests?: ReturnType<typeof useRequestHistory>['rows'];
  requestError?: string;
  requestsLoaded?: boolean;
}) {
  const positiveSeq = (value?: string) => {
    const n = value && /^[1-9]\d*$/.test(value) ? Number(value) : null;
    return n && Number.isSafeInteger(n) ? n : null;
  };
  const eventSeq = positiveSeq(event);
  const originSeq = positiveSeq(origin);
  const allEntries = useMemo(
    () => activityEntries(events, deployments, jobs, requests).slice(0, limit),
    [events, deployments, jobs, requests, limit],
  );
  const lookup = (entry: ActivityEntry) =>
    entry.links.some((link) =>
      ['Deployment', 'View creation event'].includes(link.label),
    )
      ? undefined
      : entry.originLookupSeq;
  const origins = useEventOrigins(
    filters && !requestTimelinePath,
    allEntries.flatMap((entry) => {
      const seq = lookup(entry);
      return seq === undefined ? [] : [seq];
    }),
    originSeq,
  );
  const originResult = originSeq === null ? undefined : origins.get(originSeq);
  const recovered =
    originResult && originResult !== 'unavailable' ? originResult : null;
  const focusSeq = recovered?.seq ?? eventSeq;
  const requestById = useMemo(
    () => new Map(requests?.map((row) => [row.id, row])),
    [requests],
  );
  const focusedRequest = request ? requestById.get(request) : undefined;
  const focusMode = originSeq !== null || focusSeq !== null;
  const available = filterCategories
    ? typeFilters.filter(
        ([id]) =>
          !id ||
          filterCategories.includes(id) ||
          allEntries.some((entry) => filterTypeOf(entry) === id),
      )
    : typeFilters;
  const requested = new Set(filterType?.split(',').filter(Boolean));
  const types = focusMode
    ? []
    : available.flatMap(([id]) => (id && requested.has(id) ? [id] : []));
  if (focusedRequest && types.length && !types.includes('request'))
    types.push('request');
  function changeFilters(
    selected: readonly EventFilterType[],
    outcome: string,
  ) {
    const type = available
      .flatMap(([id]) => (id && selected.includes(id) ? [id] : []))
      .join(',');
    const path = eventsPath({ type, outcome });
    go(
      requestTimelinePath
        ? requestTimelinePath + path.slice('events'.length)
        : path,
    );
  }
  const requestedOutcome = focusedRequest
    ? { complete: 'success', failed: 'failed', cancelled: 'cancelled' }[
        requestOutcome(focusedRequest)
      ]
    : undefined;
  const outcome =
    !focusMode &&
    filterOutcome &&
    Object.hasOwn(activityOutcomes, filterOutcome) &&
    (!requestedOutcome || requestedOutcome === filterOutcome)
      ? filterOutcome
      : '';
  const entries =
    recovered &&
    !allEntries.some((entry) =>
      entry.steps.some((step) => step.seq === recovered.seq),
    )
      ? [...allEntries, ...activityEntries([recovered], deployments)].sort(
          (a, b) => b.ts - a.ts,
        )
      : allEntries;
  const originStatus =
    originSeq === null || recovered
      ? null
      : originResult === undefined
        ? 'Looking for the creation event…'
        : originResult === 'unavailable'
          ? 'Creation history is unavailable.'
          : 'No recorded creation event was found.';
  const [rowLimit, setRowLimit] = useState(50);
  const filtersOn = Boolean(types.length || outcome);
  const visible = filtersOn
    ? activityWithGaps(
        entries,
        (entry) =>
          (!types.length || types.includes(filterTypeOf(entry))) &&
          (!outcome || activityOutcome(entry) === outcome),
      )
    : entries;
  const focusIndex =
    focusSeq !== null
      ? visible.findIndex((entry) =>
          entry.steps.some((step) => step.seq === focusSeq),
        )
      : request
        ? visible.findIndex((entry) => entry.requestId === request)
        : -1;
  const focusKey =
    focusSeq !== null
      ? `event:${focusSeq}`
      : request
        ? `request:${request}`
        : null;
  const displayLimit = Math.max(rowLimit, focusIndex + 1);
  const displayed = visible.slice(0, displayLimit);
  const hasMatch = visible.some((entry) => !entry.omitted);

  return (
    <section
      aria-label={
        scopeLabel ?? (limit ? 'Recent activity' : 'Activity timeline')
      }
      className="min-w-0"
    >
      {filters && (
        <>
          {!requestTimelinePath && (
            <p className="mb-4 text-sm text-muted-foreground">
              What’s running, what finished, and what needs attention.
            </p>
          )}
          <div className="mb-5 flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label="Activity type"
              className="flex flex-wrap items-center gap-2"
            >
              {available.map(([id, label]) => {
                const selected = id ? types.includes(id) : !types.length;
                const tone = id === 'models' ? 'model' : id;
                const FilterIcon = tone ? icons[tone] : null;
                const tint =
                  selected && tone
                    ? `${typeColors[tone]} border-[color:color-mix(in_oklab,currentColor_35%,transparent)] bg-[var(--event-tint)] hover:bg-[var(--event-tint)] hover:text-[color:var(--event-ink)] dark:hover:bg-[var(--event-tint)]`
                    : undefined;
                return (
                  <Button
                    key={id}
                    type="button"
                    size="sm"
                    variant={tint ? 'ghost' : selected ? 'default' : 'outline'}
                    className={tint}
                    aria-pressed={selected}
                    onClick={() =>
                      changeFilters(
                        !id
                          ? []
                          : selected
                            ? types.filter((type) => type !== id)
                            : [...types, id],
                        outcome,
                      )
                    }
                  >
                    {FilterIcon && (
                      <FilterIcon aria-hidden="true" data-filter-icon={id} />
                    )}
                    {label}
                  </Button>
                );
              })}
            </div>
            <label className="min-w-32 grow sm:ms-auto sm:grow-0">
              <span className="sr-only">Outcome</span>
              <ChoicePicker
                label="Outcome"
                value={outcome}
                onValueChange={(pickedValue) =>
                  changeFilters(types, pickedValue)
                }
              >
                <PickerOption value="">All outcomes</PickerOption>
                {Object.entries(activityOutcomes).map(([key, label]) => (
                  <PickerOption key={key} value={key}>
                    {label}
                  </PickerOption>
                ))}
              </ChoicePicker>
            </label>
            {filtersOn && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => changeFilters([], '')}
              >
                Clear filters
              </Button>
            )}
          </div>
        </>
      )}
      {requestError && !limit && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          Request history could not refresh. Other activity is still available.
        </p>
      )}
      {originStatus && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {originStatus}
        </p>
      )}
      {request && focusIndex < 0 && !requestError && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          {requestsLoaded
            ? 'This request is no longer in recent history.'
            : 'Loading request details…'}
        </p>
      )}
      {focusSeq !== null && focusIndex < 0 && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          The linked event is not in the recent timeline.
        </p>
      )}
      <div className="mb-5">
        <div className="space-y-5">
          {!hasMatch && (
            <p className="text-sm text-muted-foreground">
              {filtersOn
                ? 'No activity matches these filters.'
                : 'No recent activity yet.'}
            </p>
          )}
          {activitySections(displayed).map(({ id, title, entries: rows }) => (
            <section key={id} aria-label={title} className="space-y-2">
              {!limit && (
                <h2 className="font-heading text-lg font-semibold">{title}</h2>
              )}
              <ol className="relative space-y-2 before:absolute before:inset-y-4 before:start-[0.875rem] before:w-px before:bg-border sm:before:start-4">
                {rows.map((entry) =>
                  entry.omitted ? (
                    <OmittedRow key={entry.id} />
                  ) : (
                    <TimelineRow
                      key={entry.id}
                      entry={entry}
                      deployments={deployments}
                      refresh={refresh}
                      renderDownloadActions={renderDownloadActions}
                      eventFilters={
                        filters ? { type: types.join(','), outcome } : undefined
                      }
                      requestTimelinePath={requestTimelinePath}
                      omitRequestSubject={omitRequestSubject}
                      focusKey={entry === visible[focusIndex] ? focusKey : null}
                      requestRow={
                        entry.requestId
                          ? requestById.get(entry.requestId)
                          : undefined
                      }
                      focusIndex={
                        entry === visible[focusIndex] ? focusIndex : -1
                      }
                      originHref={
                        filters && !requestTimelinePath
                          ? (() => {
                              const seq = lookup(entry);
                              const result =
                                seq === undefined
                                  ? undefined
                                  : origins.get(seq);
                              return result && result !== 'unavailable'
                                ? '#/' + eventsPath({ origin: seq })
                                : undefined;
                            })()
                          : undefined
                      }
                    />
                  ),
                )}
              </ol>
            </section>
          ))}
        </div>
        {visible.length > displayLimit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={() => setRowLimit(displayLimit + 50)}
          >
            Show more activity
          </Button>
        )}
      </div>
    </section>
  );
}

function OmittedRow() {
  return (
    <li className="relative flex min-h-6 items-center">
      <span className="relative grid h-6 w-7 place-items-center bg-background text-muted-foreground sm:w-8">
        <Ellipsis className="size-4" aria-hidden="true" />
        <span className="sr-only">Filtered events omitted</span>
      </span>
    </li>
  );
}

function TimelineRow({
  entry,
  deployments,
  refresh,
  eventFilters,
  requestTimelinePath,
  omitRequestSubject,
  focusKey,
  focusIndex,
  requestRow,
  originHref,
  renderDownloadActions,
}: {
  entry: ActivityEntry;
  deployments: Pick<Deployment, 'id' | 'name'>[];
  refresh: () => void;
  eventFilters?: { type: string; outcome: string };
  requestTimelinePath?: string;
  omitRequestSubject?: boolean;
  focusKey: string | null;
  requestRow?: HistoryRequest;
  focusIndex: number;
  originHref?: string;
  renderDownloadActions?: (job: Job) => ReactNode;
}) {
  const problemId = useId();
  const rowRef = useRef<HTMLLIElement>(null);
  const lastFocusKey = useRef<string | null>(null);
  useEffect(() => {
    const row = rowRef.current;
    if (row && focusKey !== null) {
      if (focusKey !== lastFocusKey.current) row.focus({ preventScroll: true });
      // The stream can append newer rows after the permalink lookup resolves.
      // Reposition while this card still has focus without stealing it later.
      if (document.activeElement === row)
        row.scrollIntoView({ block: 'center' });
    }
    lastFocusKey.current = focusKey;
  }, [focusKey, focusIndex]);
  const [showProblem, setShowProblem] = useState(false);
  const type = activityType(entry);
  const unexpectedRestart = entry.serverLifecycle === 'unexpected-restart';
  const Icon = unexpectedRestart ? TriangleAlert : icons[type];
  const outcome = activityOutcome(entry);
  const serverRestart =
    unexpectedRestart || entry.serverLifecycle === 'restart';
  const observed = serverRestart
    ? entry.steps
    : entry.steps.filter(
        (step) =>
          step.kind === 'state' ||
          (entry.steps.length > 1 && step.kind !== 'job'),
      );
  const problem =
    entry.job?.error || (outcome === 'failed' ? entry.detail : undefined);
  const note = !problem && !entry.job ? entry.detail : undefined;
  const scopedDownload = Boolean(renderDownloadActions) && type === 'download';
  const partial =
    type === 'download' && partiallyDownloaded(entry.job, entry.steps);
  const fallbackResult = jobResultObject(entry.job);
  const scopedTitle =
    scopedDownload && entry.job
      ? entry.job.repo ||
        (typeof fallbackResult.repo === 'string' ? fallbackResult.repo : '') ||
        entry.title
      : '';

  const terminal = entry.state.toUpperCase();
  const stopped = terminal === 'STOPPED';
  const summary = requestRow
    ? requestOutcomes[requestOutcome(requestRow)]
    : stopped
      ? 'Stopped'
      : terminal === 'READY'
        ? 'Ready'
        : partial
          ? 'Partial download'
          : resultLabels[outcome];
  const active = outcome === 'active';
  // Prefer the recorded run link over the generic destination, without
  // swallowing separately named actions.
  const links = new Map<string, ActivityEntry['links'][number]>();
  for (const link of entry.links) {
    if (scopedDownload && ['Model', 'Downloads'].includes(link.label)) continue;
    const previous = links.get(link.label);
    if (
      !previous ||
      (!previous.href.includes('run=') && link.href.includes('run='))
    )
      links.set(link.label, link);
  }
  if (originHref)
    links.set('View creation event', {
      label: 'View creation event',
      href: originHref,
    });
  return (
    <li
      ref={rowRef}
      tabIndex={focusKey !== null ? -1 : undefined}
      data-focused-event={focusKey !== null ? 'true' : undefined}
      className="relative grid min-w-0 grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 outline-none sm:grid-cols-[2rem_minmax(0,1fr)] sm:gap-3"
    >
      <span
        title={activityTypes[type]}
        className={`relative isolate mt-2 grid size-7 place-items-center rounded-md bg-background before:absolute before:-inset-y-0.5 before:inset-x-0 before:-z-20 before:bg-background after:absolute after:inset-0 after:-z-10 after:rounded-md sm:size-8 ${unexpectedRestart ? 'after:bg-amber-500/15 text-amber-800 dark:text-amber-300' : `after:bg-[var(--event-tint)] ${typeColors[type]}`}`}
        data-event-icon={unexpectedRestart ? 'warning' : type}
      >
        <Icon className="size-4" aria-hidden="true" />
        <span className="sr-only">{activityTypes[type]}</span>
      </span>
      <div
        data-event-row="card"
        className={`min-w-0 rounded-lg border bg-card px-3 py-2.5 text-xs text-card-foreground sm:px-4${focusKey !== null ? ' ring-2 ring-primary' : ''}`}
      >
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 sm:gap-x-3">
          <h3
            aria-label={
              entry.subject && !(entry.request && omitRequestSubject)
                ? entry.title
                : undefined
            }
            className="min-w-0 font-heading text-sm font-semibold [overflow-wrap:anywhere] sm:text-base"
          >
            {scopedTitle || (entry.action ?? entry.title)}
            {!scopedTitle &&
              entry.subject &&
              !(entry.request && omitRequestSubject) && (
                <span
                  data-event-subject
                  className="mt-0.5 block font-sans text-xs font-normal text-muted-foreground sm:text-sm"
                >
                  {entry.subject}
                </span>
              )}
          </h3>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
            {summary && (
              <Badge
                variant={stopped ? 'secondary' : 'ghost'}
                className={
                  stopped
                    ? undefined
                    : resultColors[partial ? 'failed' : outcome]
                }
                data-event-status={
                  stopped ? 'stopped' : partial ? 'failed' : outcome
                }
              >
                {summary}
              </Badge>
            )}
            <time
              className="w-[4.5rem] shrink-0 whitespace-nowrap text-end"
              dateTime={new Date(entry.ts * 1000).toISOString()}
            >
              {entry.requestId ? (
                <a
                  className="rounded-sm underline decoration-muted-foreground/50 underline-offset-2 hover:text-foreground"
                  href={
                    '#/' +
                    (requestTimelinePath
                      ? requestTimelinePath +
                        eventsPath({
                          ...eventFilters,
                          request: entry.requestId,
                        }).slice('events'.length)
                      : eventsPath({
                          ...(eventFilters ?? { type: 'request' }),
                          request: entry.requestId,
                        }))
                  }
                  aria-label={`Link to request event at ${shortTime.format(entry.ts * 1000)}`}
                >
                  {shortTime.format(entry.ts * 1000)}
                </a>
              ) : (
                shortTime.format(entry.ts * 1000)
              )}
            </time>
          </span>
        </div>
        {requestRow && <RequestEventFacts row={requestRow} />}
        {type === 'download' && <DownloadFiles entry={entry} />}
        {partial && (
          <p className="mt-1 font-medium text-destructive">
            Some files could not be downloaded
          </p>
        )}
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
        {unexpectedRestart && (
          <p className="mt-1 font-medium text-amber-800 dark:text-amber-300">
            Stopped unexpectedly
          </p>
        )}
        {note && (
          <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
            {note}
          </p>
        )}
        {observed.length > 0 && (
          <div className="mt-2 border-t pt-2">
            <ol
              aria-label="Observed steps"
              className="space-y-1.5 text-muted-foreground"
            >
              {observed.map((step, index) => {
                const state = serverRestart
                  ? step.data?.state === 'stopped'
                    ? 'STOPPED'
                    : 'READY'
                  : step.data?.to;
                const label = serverRestart
                  ? step.data?.state === 'stopped'
                    ? 'Stopped'
                    : 'Started'
                  : step.kind === 'state' && typeof state === 'string'
                    ? stateSteps[state] || eventText(step, deployments)
                    : eventText(step, deployments);
                const current = active && index === observed.length - 1;
                const tone =
                  state === 'FAILED' || state === 'DEGRADED'
                    ? 'failure'
                    : state === 'READY'
                      ? 'ready'
                      : state === 'STOPPED'
                        ? 'stopped'
                        : current
                          ? 'active'
                          : 'intermediate';
                const dot = {
                  failure: 'bg-red-500',
                  ready: 'bg-emerald-500',
                  stopped: 'bg-muted-foreground',
                  active: 'bg-sky-500',
                  intermediate:
                    'border border-muted-foreground/65 bg-transparent',
                }[tone];
                return (
                  <li
                    key={step.seq}
                    aria-current={current ? 'step' : undefined}
                    className={`grid min-w-0 grid-cols-[0.375rem_minmax(0,1fr)_auto] items-baseline gap-x-2 ${current ? 'font-medium text-card-foreground' : ''}`}
                  >
                    <span
                      className={`mt-1.5 size-1.5 self-start rounded-full ${dot}`}
                      data-step-tone={tone}
                      aria-hidden="true"
                    />
                    <span className="[overflow-wrap:anywhere]">{label}</span>
                    <time
                      className="whitespace-nowrap text-muted-foreground tabular-nums"
                      dateTime={new Date(step.ts * 1000).toISOString()}
                    >
                      {stepTime.format(step.ts * 1000)}
                    </time>
                  </li>
                );
              })}
            </ol>
          </div>
        )}
        {(problem || entry.job || links.size > 0) && (
          <div className="mt-2 flex min-w-0 flex-wrap items-center justify-end gap-2 empty:hidden">
            {entry.job && <DownloadStop job={entry.job} refresh={refresh} />}
            {scopedDownload && entry.job && renderDownloadActions?.(entry.job)}
            {[...links.values()].map((link) => {
              const label =
                link.label === 'Downloads' &&
                ['FAILED', 'CANCELLED'].includes(entry.state)
                  ? 'Review download'
                  : link.label;
              const ActionIcon = actionIcons[link.label] || Info;
              return (
                <a
                  key={link.label}
                  className={buttonVariants({
                    variant: 'outline',
                    size: 'icon-lg',
                  })}
                  href={link.href}
                  aria-label={label}
                  title={label}
                >
                  <ActionIcon aria-hidden="true" />
                </a>
              );
            })}
            {problem && !scopedDownload && (
              <Button
                type="button"
                size="icon-lg"
                variant="outline"
                aria-label={showProblem ? 'Hide error' : 'View error'}
                title={showProblem ? 'Hide error' : 'View error'}
                aria-controls={problemId}
                aria-expanded={showProblem}
                onClick={() => setShowProblem(!showProblem)}
              >
                <Info aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
        {problem && (
          <p
            id={problemId}
            hidden={!showProblem && !scopedDownload}
            className="mt-2 text-destructive [overflow-wrap:anywhere]"
          >
            {problem}
          </p>
        )}
      </div>
    </li>
  );
}

function DownloadFiles({ entry }: { entry: ActivityEntry }) {
  const files = recordedDownloadFiles(entry.job, entry.steps);
  if (!files.length) {
    const result = jobResultObject(entry.job);
    // Legacy model results may expose a display name rather than an exact
    // repository path. Preserve the display name without calling it a file.
    const displayName =
      entry.job?.name === 'Download model' && typeof result.name === 'string'
        ? result.name
        : '';
    const queued = entry.state === 'QUEUED';
    const resolving = entry.state === 'RUNNING' && !entry.job?.file_names;
    return (
      <div className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
        {displayName && <p>{displayName}</p>}
        {!queued && !resolving && (
          <p>
            {entry.job?.filename === '__safetensors__'
              ? 'Safetensors snapshot · file names not recorded'
              : 'File names not recorded'}
          </p>
        )}
      </div>
    );
  }

  function fileList(selection: typeof files, label: string) {
    return (
      <ul aria-label={label} className="divide-y divide-border/60">
        {selection.map(({ name, label }) => {
          const FileIcon =
            label === 'Multimodal projector'
              ? FileImage
              : label === 'Model weights'
                ? FileBox
                : File;
          return (
            <li
              key={name}
              className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 px-2.5 py-1.5 sm:grid-cols-[auto_minmax(0,1fr)_auto] sm:items-center"
            >
              <FileIcon
                aria-hidden="true"
                className="mt-0.5 size-3.5 text-muted-foreground sm:mt-0"
              />
              <span className="min-w-0 font-mono text-xs font-medium text-card-foreground [overflow-wrap:anywhere]">
                {name}
              </span>
              {label && (
                <Badge
                  variant="outline"
                  className="col-start-2 mt-1 w-fit text-[0.625rem] text-muted-foreground sm:col-start-3 sm:mt-0"
                >
                  {label}
                </Badge>
              )}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <div className="my-2 max-w-2xl overflow-hidden rounded-md border border-border/60 bg-muted/15">
      <div className="flex justify-between gap-2 border-b border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground">
        <span className="font-medium">Files</span>
        <span className="tabular-nums">{files.length}</span>
      </div>
      {fileList(files.slice(0, 3), 'Files in this download')}
      {files.length > 3 && (
        <details className="border-t border-border/60 text-muted-foreground">
          <summary className="cursor-pointer rounded-sm px-2.5 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
            Show {files.length - 3} more {files.length === 4 ? 'file' : 'files'}
          </summary>
          <div className="border-t border-border/60">
            {fileList(files.slice(3), 'Additional files in this download')}
          </div>
        </details>
      )}
    </div>
  );
}
