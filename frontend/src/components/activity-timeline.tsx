import { InfiniteFooter } from './infinite-footer';
import { useActivityPages } from '@/hooks/use-activity-pages';
import { MakeRoom } from './make-room';
import type { ReactNode } from 'react';
import {
  activityTone as typeColors,
  activityTypeIcons,
} from '@/activity-tokens';
import {
  Activity,
  History,
  Box,
  Download,
  FileText,
  FileBox,
  FileImage,
  File,
  Info,
  ListFilter,
  Ellipsis,
  Settings2,
  Server,
} from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  InfoChip,
  SegmentedPill,
  StatusBadge,
} from '@/components/label-patterns';
import { Button, buttonVariants } from '@/components/ui/button';
import { CodeBlock } from '@/components/ui/code-block';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import {
  ActivityOutcomeFilters,
  type ActivityOutcomeFilter,
} from '@/components/activity-outcome-filters';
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
  activityWithGaps,
  type ActivityEntry,
} from '@/lib/activity';
import { eventText } from '@/ui';
import { eventsPath, go } from '@/navigation';
import { RequestEventFacts } from '@/components/request-history';
import { useRequestHistory } from '@/hooks/use-request-history';
import { useEventOrigins } from '@/hooks/use-event-origins';
import { ActivityEventMark } from '@/components/activity-appearance';
import type { Deployment, HistoryRequest, Job, OperationEvent } from '@/types';
import { requestOutcome, requestOutcomes } from '@/lib/request-timeline';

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
  ['', 'All'],
  ['request', 'Requests'],
  ['download', 'Downloads'],
  ['models', 'Models'],
  ['engine', 'Engines'],
  ['deployment', 'Deployments'],
  ['system', 'System'],
] as const;
type EventFilterType = Exclude<(typeof typeFilters)[number][0], ''>;
const filterGroups: readonly {
  label: string;
  ids: readonly EventFilterType[];
}[] = [
  { label: 'Operations', ids: ['request', 'download', 'system'] },
  { label: 'Resources', ids: ['models', 'engine', 'deployment'] },
];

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
  prepareHistory?: (events: OperationEvent[]) => {
    events: OperationEvent[];
    jobs: Job[];
  };
};

const noJobs: Job[] = [];
export function ActivityTimeline(props: ActivityProps) {
  return props.includeRequests || props.prepareHistory ? (
    <ActivityWithRequests {...props} />
  ) : (
    <Timeline {...props} />
  );
}

function ActivityWithRequests(props: ActivityProps) {
  const { events: liveEvents, event: focusedEvent, prepareHistory } = props;
  const history = useActivityPages(
    !props.limit,
    props.requestDeploymentId,
    props.event,
    props.request,
  );
  const through = history.pages.at(-1)?.through;
  const retainedEvents = useMemo(() => {
    const bySeq = new Map(
      history.pages
        .flatMap((page) => page.events)
        .map((event) => [event.seq, event]),
    );
    for (const event of liveEvents)
      if (
        through == null ||
        event.ts >= through ||
        String(event.seq) === focusedEvent
      )
        bySeq.set(event.seq, event);
    return [...bySeq.values()];
  }, [history.pages, liveEvents, focusedEvent, through]);
  const scoped = useMemo(
    () => prepareHistory?.(retainedEvents),
    [prepareHistory, retainedEvents],
  );
  const { rows, error, loaded } = useRequestHistory(
    props.requestDeploymentId,
    Boolean(props.limit),
    !props.limit,
  );
  const members = props.requestMemberIds;
  const requests = useMemo(() => {
    const retained = new Map(
      history.pages
        .flatMap((page) => page.requests)
        .map((row) => [row.id, row]),
    );
    for (const row of rows)
      if (
        through == null ||
        (row.ts ?? 0) >= through ||
        row.id === props.request
      )
        retained.set(row.id, row);
    return [...retained.values()].filter(
      (row) =>
        !members || (row.deployment_id && members.includes(row.deployment_id)),
    );
  }, [history.pages, members, props.request, rows, through]);
  return (
    <Timeline
      {...props}
      events={scoped?.events ?? retainedEvents}
      jobs={(scoped?.jobs ?? props.jobs)?.filter(
        (job) =>
          through == null ||
          (job.ended_at ?? job.created_at) >= through ||
          ['QUEUED', 'RUNNING', 'STOPPING', 'CANCELLING'].includes(job.state),
      )}
      requests={requests}
      history={history}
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
  history,
  request,
}: ActivityProps & {
  requests?: ReturnType<typeof useRequestHistory>['rows'];
  requestError?: string;
  requestsLoaded?: boolean;
  history?: ReturnType<typeof useActivityPages>;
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
  const requestedOutcome = focusedRequest
    ? { complete: 'success', failed: 'failed', cancelled: 'cancelled' }[
        requestOutcome(focusedRequest)
      ]
    : undefined;
  const outcomeOrder = Object.keys(activityOutcomes) as ActivityOutcomeFilter[];
  const wantedOutcomes = new Set(filterOutcome?.split(','));
  const selectedOutcomes =
    !focusMode && (!requestedOutcome || wantedOutcomes.has(requestedOutcome))
      ? outcomeOrder.filter((key) => wantedOutcomes.has(key))
      : [];
  const outcome = selectedOutcomes.join(',');
  function changeFilters(
    selected: readonly EventFilterType[],
    outcomes: readonly ActivityOutcomeFilter[],
  ) {
    const type = available
      .flatMap(([id]) => (id && selected.includes(id) ? [id] : []))
      .join(',');
    const path = eventsPath({
      type,
      outcome: outcomeOrder.filter((id) => outcomes.includes(id)).join(','),
    });
    go(
      requestTimelinePath
        ? requestTimelinePath + path.slice('events'.length)
        : path,
    );
  }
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
  const [pageSize, setPageSize] = useState({ filters: '', rows: 50 });
  const filterKey = types.join(',') + '/' + outcome;
  const rowLimit = pageSize.filters === filterKey ? pageSize.rows : 50;
  const filtersOn = Boolean(types.length || outcome);
  const visible = filtersOn
    ? activityWithGaps(
        entries,
        (entry) =>
          (!types.length || types.includes(filterTypeOf(entry))) &&
          (!selectedOutcomes.length ||
            selectedOutcomes.includes(activityOutcome(entry))),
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
  const sections = activitySections(displayed);
  const hasMatch = visible.some((entry) => !entry.omitted);
  const localMore = visible.length > displayLimit;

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
              className="pattern-pill-groups pattern-pill-groups--compact"
            >
              <div className="self-end">
                <SegmentedPill
                  mode="multiple"
                  label="All activity"
                  options={[
                    {
                      id: 'all',
                      label: 'All',
                      Icon: ListFilter,
                      tone: '[--event-ink:var(--foreground)]',
                    },
                  ]}
                  value={filtersOn ? [] : ['all']}
                  onChange={() => changeFilters([], [])}
                />
              </div>
              {filterGroups.map(({ label, ids }) => {
                const options = available.flatMap(([id, caption]) => {
                  if (!id || !ids.includes(id)) return [];
                  const tone = id === 'models' ? 'model' : id;
                  return [
                    {
                      id,
                      label: caption,
                      Icon: activityTypeIcons[tone],
                      tone: typeColors[tone],
                    },
                  ];
                });
                return (
                  options.length > 0 && (
                    <div key={label} className="space-y-1">
                      <p className="mb-0 text-xs text-muted-foreground">
                        {label}
                      </p>
                      <SegmentedPill
                        mode="multiple"
                        label={label}
                        options={options}
                        value={types.filter((type) => ids.includes(type))}
                        onChange={(next) =>
                          changeFilters(
                            [
                              ...types.filter((type) => !ids.includes(type)),
                              ...next,
                            ],
                            selectedOutcomes,
                          )
                        }
                      />
                    </div>
                  )
                );
              })}
            </div>
            <ActivityOutcomeFilters
              value={selectedOutcomes}
              onChange={(next) => changeFilters(types, next)}
            />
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
          {requestsLoaded && !history?.busy
            ? 'This request is no longer in recent history.'
            : 'Loading request details…'}
        </p>
      )}
      {focusSeq !== null && focusIndex < 0 && !history?.busy && (
        <p role="status" className="mb-2 text-sm text-muted-foreground">
          The linked event is not in the recent timeline.
        </p>
      )}
      <div className="mb-5">
        <MakeRoom
          className="space-y-5"
          surface="timeline"
          paused={focusMode || Boolean(request)}
          order={displayed.map(({ id }) => id)}
        >
          {!hasMatch && !history?.more && !history?.busy && (
            <p className="text-sm text-muted-foreground">
              {filtersOn
                ? 'No activity matches these filters.'
                : 'No recent activity yet.'}
            </p>
          )}
          {sections.map(({ id, title, entries: rows }) => (
            <section key={id} aria-label={title} className="space-y-2">
              {!limit && (
                <h2 className="font-heading text-lg font-semibold">{title}</h2>
              )}
              <ol className="relative space-y-2 before:absolute before:inset-y-4 before:start-[0.875rem] before:w-px before:bg-border sm:before:start-4">
                {rows.map((entry) =>
                  entry.omitted ? (
                    <OmittedRow key={entry.id} id={entry.id} />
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
        </MakeRoom>
        {!limit && (
          <InfiniteFooter
            more={localMore || Boolean(history?.more)}
            busy={!localMore && history?.busy}
            error={localMore ? undefined : history?.error}
            progress={rowLimit + (history?.pages.length ?? 0)}
            load={() => {
              if (localMore)
                setPageSize({ filters: filterKey, rows: displayLimit + 50 });
              else history?.load();
            }}
            label="older activity"
          />
        )}
      </div>
    </section>
  );
}

function OmittedRow({ id }: { id: string }) {
  return (
    <li data-make-room-item={id} className="relative flex min-h-6 items-center">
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
  const outcome = activityOutcome(entry);
  const serverRestart =
    unexpectedRestart || entry.serverLifecycle === 'restart';
  const loadSteps = entry.steps.filter(
    (step) => step.kind === 'model_load_step',
  );
  const observed = serverRestart
    ? entry.steps
    : loadSteps.length
      ? loadSteps
      : entry.steps.filter(
          (step) =>
            step.kind === 'state' ||
            step.kind === 'deployment_import_step' ||
            (entry.steps.length > 1 && step.kind !== 'job'),
        );
  const legacyMultiModelLoad =
    !loadSteps.length &&
    (entry.job?.name === 'Load model' ||
      entry.steps.some(
        (step) => step.kind === 'job' && step.data?.name === 'Load model',
      )) &&
    new Set(
      observed
        .filter((step) => step.kind === 'state')
        .map((step) => step.deployment_id),
    ).size > 1;
  const problem =
    entry.job?.error || (outcome === 'failed' ? entry.detail : undefined);
  const extendedProblem =
    problem && (problem.includes('\n') || problem.length > 200);
  const firstLine =
    problem?.trimStart().split(/\r?\n/, 1)[0] || 'Operation failed';
  const summaryProblem =
    firstLine.length > 180
      ? firstLine.slice(0, 179).trimEnd() + '…'
      : firstLine;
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
      data-make-room-item={entry.id}
      tabIndex={focusKey !== null ? -1 : undefined}
      data-focused-event={focusKey !== null ? 'true' : undefined}
      className="relative grid min-w-0 grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-2 outline-none sm:grid-cols-[2rem_minmax(0,1fr)] sm:gap-3"
    >
      <ActivityEventMark type={type} warning={unexpectedRestart} />
      <div
        data-event-row="card"
        data-deferred-result=""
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
              <StatusBadge
                tone={
                  stopped
                    ? 'stopped'
                    : partial
                      ? 'failed'
                      : outcome === 'recorded'
                        ? 'neutral'
                        : outcome
                }
                eventStatus={stopped ? 'stopped' : partial ? 'failed' : outcome}
              >
                {summary}
              </StatusBadge>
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
                  : step.kind === 'model_load_step' &&
                      step.data?.message === 'Model loaded'
                    ? 'READY'
                    : step.data?.to;
                const baseLabel = serverRestart
                  ? step.data?.state === 'stopped'
                    ? 'Stopped'
                    : 'Started'
                  : step.kind === 'state' && typeof state === 'string'
                    ? stateSteps[state] || eventText(step, deployments)
                    : eventText(step, deployments);
                const label =
                  legacyMultiModelLoad &&
                  step.kind === 'state' &&
                  typeof step.data?.name === 'string'
                    ? `${baseLabel} · ${step.data.name}`
                    : baseLabel;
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
        {extendedProblem && (
          <p className="mt-2 text-destructive [overflow-wrap:anywhere]">
            {summaryProblem}
          </p>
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
            {extendedProblem && (
              <Sheet>
                <SheetTrigger
                  render={<Button type="button" variant="outline" size="sm" />}
                >
                  <Info aria-hidden="true" /> Error details
                </SheetTrigger>
                <SheetContent
                  side="bottom"
                  className="mx-auto max-h-[85dvh] max-w-4xl overflow-y-auto"
                >
                  <SheetHeader className="pr-12">
                    <SheetTitle>Error details</SheetTitle>
                    <SheetDescription>
                      {entry.subject
                        ? `${entry.action ?? entry.title}: ${entry.subject}`
                        : entry.title}
                    </SheetDescription>
                  </SheetHeader>
                  <div className="min-w-0 px-4 pb-4 sm:px-6 sm:pb-6">
                    <CodeBlock
                      text={problem}
                      title="Diagnostics"
                      copyLabel="Copy diagnostics"
                      defaultWrap={true}
                    />
                  </div>
                </SheetContent>
              </Sheet>
            )}
            {problem && !extendedProblem && !scopedDownload && (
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
        {problem && !extendedProblem && (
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
                <InfoChip className="col-start-2 mt-1 sm:col-start-3 sm:mt-0">
                  {label}
                </InfoChip>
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
