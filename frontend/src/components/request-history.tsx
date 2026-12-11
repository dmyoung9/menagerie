import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import {
  Table,
  TableHeader,
  TableHead,
  TableBody,
  TableRow,
  TableCell,
} from '@/components/ui/table';
import { Card, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { Empty, number } from '@/ui';
import { timestamp } from '@/lib/formatters';
import {
  requestDuration,
  requestOutcome,
  requestOutcomes,
  requestPhases,
  requestSortFields,
  sortRequests,
  type RequestSortField,
} from '@/lib/request-timeline';
import { useRequestHistory } from '@/hooks/use-request-history';
import type { HistoryRequest, Deployment } from '@/types';

function RequestOutcome({ row }: { row: HistoryRequest }) {
  const value = requestOutcome(row);
  return (
    <Badge
      variant={
        value === 'failed'
          ? 'destructive'
          : value === 'complete'
            ? 'default'
            : 'secondary'
      }
    >
      {requestOutcomes[value]}
    </Badge>
  );
}

export function RequestHistory({
  deploymentId,
  deployments = [],
  initialSearch = '',
}: {
  deploymentId?: string;
  initialSearch?: string;
  deployments?: Deployment[];
}) {
  const { rows, error: failure, loaded } = useRequestHistory(deploymentId);
  const [search, setSearch] = useState(initialSearch);
  const [model, setModel] = useState('');
  const [outcome, setOutcome] = useState('');
  const [windowSeconds, setWindowSeconds] = useState('');
  const [sort, setSort] = useState<{ field: RequestSortField; desc: boolean }>({
    field: 'ts',
    desc: true,
  });
  const isGlobal = !deploymentId;

  const byId = new Map(deployments.map((d) => [d.id, d]));
  const modelName = (row: HistoryRequest) =>
    row.data.model_alias ||
    (row.deployment_id && byId.get(row.deployment_id)?.name) ||
    '—';
  const modelChoices = [
    ...new Map(
      rows.map((r) => [r.deployment_id || modelName(r), modelName(r)]),
    ),
  ].sort((a, b) => a[1].localeCompare(b[1]));
  const cutoff = windowSeconds
    ? Date.now() / 1000 - Number(windowSeconds)
    : null;
  const query = search.trim().toLocaleLowerCase();
  const visible = sortRequests(
    rows.filter(
      (row) =>
        (!isGlobal ||
          !model ||
          (row.deployment_id || modelName(row)) === model) &&
        (!outcome || requestOutcome(row) === outcome) &&
        (cutoff === null || (row.ts ?? 0) >= cutoff) &&
        (!query ||
          [
            row.id,
            modelName(row),
            row.deployment_id && byId.get(row.deployment_id)?.name,
          ].some((value) => value?.toLocaleLowerCase().includes(query))),
    ),
    sort.field,
    sort.desc,
  );
  const hasFilters = !!(
    search ||
    (isGlobal && model) ||
    outcome ||
    windowSeconds
  );
  const timingScale = visible.reduce(
    (max, row) => Math.max(max, requestPhases(row)?.total ?? 0),
    0,
  );
  const loading = !failure && !loaded;

  function sortBy(field: RequestSortField) {
    setSort((prev) => ({
      field,
      desc: prev.field === field ? !prev.desc : true,
    }));
  }
  const header = (field: RequestSortField, numeric = false) => (
    <TableHead
      role="columnheader"
      aria-sort={
        sort.field === field
          ? sort.desc
            ? 'descending'
            : 'ascending'
          : undefined
      }
      className={numeric ? 'text-right' : undefined}
    >
      <Button
        variant="ghost"
        size="sm"
        type="button"
        className={numeric ? '-me-2' : '-ms-2'}
        onClick={() => sortBy(field)}
      >
        {requestSortFields[field]}
        {sort.field === field &&
          (sort.desc ? (
            <ArrowDown aria-hidden="true" />
          ) : (
            <ArrowUp aria-hidden="true" />
          ))}
      </Button>
    </TableHead>
  );
  return (
    <Card className="mb-5 min-w-0">
      <CardContent className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-40 flex-1 space-y-1 text-xs">
            <span>Search requests</span>
            <Input
              type="search"
              placeholder="Model or request ID"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          {isGlobal && (
            <label className="min-w-36 grow space-y-1 text-xs sm:grow-0">
              <span>Deployment / model</span>
              <NativeSelect
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <NativeSelectOption value="">All models</NativeSelectOption>
                {modelChoices.map(([id, name]) => (
                  <NativeSelectOption key={id} value={id}>
                    {name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
          <label className="min-w-24 grow space-y-1 text-xs sm:grow-0">
            <span>Outcome</span>
            <NativeSelect
              value={outcome}
              onChange={(e) => setOutcome(e.target.value)}
            >
              <NativeSelectOption value="">All outcomes</NativeSelectOption>
              {Object.entries(requestOutcomes).map(([id, name]) => (
                <NativeSelectOption key={id} value={id}>
                  {name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="min-w-24 grow space-y-1 text-xs sm:grow-0">
            <span>Time range</span>
            <NativeSelect
              value={windowSeconds}
              onChange={(e) => setWindowSeconds(e.target.value)}
            >
              <NativeSelectOption value="">Any time</NativeSelectOption>
              <NativeSelectOption value="3600">Past hour</NativeSelectOption>
              <NativeSelectOption value="86400">
                Past 24 hours
              </NativeSelectOption>
              <NativeSelectOption value="604800">
                Past 7 days
              </NativeSelectOption>
            </NativeSelect>
          </label>
          <label className="grow space-y-1 text-xs lg:hidden">
            <span>Sort by</span>
            <NativeSelect
              value={sort.field + (sort.desc ? ':desc' : ':asc')}
              onChange={(e) => {
                const [field, direction] = e.target.value.split(':');
                setSort({
                  field: field as RequestSortField,
                  desc: direction === 'desc',
                });
              }}
            >
              {(
                ['ts', 'latency', 'prompt_tokens', 'output_tokens'] as const
              ).map((field) =>
                (['desc', 'asc'] as const).map((order) => (
                  <NativeSelectOption
                    key={field + order}
                    value={field + ':' + order}
                  >
                    {requestSortFields[field]} ·{' '}
                    {field === 'ts'
                      ? order === 'desc'
                        ? 'newest'
                        : 'oldest'
                      : order === 'desc'
                        ? 'highest'
                        : 'lowest'}
                  </NativeSelectOption>
                )),
              )}
            </NativeSelect>
          </label>
          {hasFilters && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setSearch('');
                setModel('');
                setOutcome('');
                setWindowSeconds('');
              }}
            >
              Clear filters
            </Button>
          )}
        </div>
        {failure && (
          <p role="alert" className="text-sm text-destructive">
            {failure}
          </p>
        )}
        {loading ? (
          <p role="status" className="text-sm text-muted-foreground">
            Loading requests…
          </p>
        ) : visible.length ? (
          <>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-2 rounded-sm bg-primary"
                />
                Before first token
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="size-2 rounded-sm bg-chart-2"
                />
                After first token
              </span>
            </div>
            <Table role="table" aria-label="Requests" className="max-lg:block">
              <TableHeader role="rowgroup" className="max-lg:hidden">
                <TableRow role="row">
                  {header('ts')}
                  <TableHead role="columnheader">Outcome</TableHead>
                  {isGlobal && <TableHead role="columnheader">Model</TableHead>}
                  {header('prompt_tokens', true)}
                  {header('output_tokens', true)}
                  {header('latency', true)}
                  <TableHead role="columnheader">
                    <span className="sr-only">Diagnostics</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody role="rowgroup" className="max-lg:block">
                {visible.map((row) => (
                  <TableRow
                    key={row.id}
                    role="row"
                    className="max-lg:grid max-lg:grid-cols-2 max-lg:gap-x-3 max-lg:gap-y-2 max-lg:py-3"
                  >
                    <TableCell
                      role="cell"
                      className="max-lg:whitespace-normal max-lg:p-0"
                    >
                      <RowLabel>Time</RowLabel>
                      {timestamp(row.ts)}
                    </TableCell>
                    <TableCell
                      role="cell"
                      className="max-lg:justify-self-end max-lg:self-center max-lg:p-0"
                    >
                      <RequestOutcome row={row} />
                    </TableCell>
                    {isGlobal && (
                      <TableCell
                        role="cell"
                        className="whitespace-normal [overflow-wrap:anywhere] max-lg:col-span-2 max-lg:p-0"
                      >
                        <RowLabel>Model</RowLabel>
                        {row.deployment_id ? (
                          <a
                            className="hover:underline"
                            href={`#/deployments/${byId.get(row.deployment_id)?.unit_id || row.deployment_id}`}
                          >
                            {modelName(row)}
                          </a>
                        ) : (
                          modelName(row)
                        )}
                      </TableCell>
                    )}
                    <TableCell
                      role="cell"
                      className="tabular-nums max-lg:p-0 lg:text-right"
                    >
                      <RowLabel>Prompt tokens</RowLabel>
                      <TokenCount
                        value={row.data.prompt_tokens}
                        cached={row.data.cached_prompt_tokens}
                      />
                    </TableCell>
                    <TableCell
                      role="cell"
                      className="tabular-nums max-lg:p-0 lg:text-right"
                    >
                      <RowLabel>Output tokens</RowLabel>
                      <TokenCount value={row.data.output_tokens} />
                    </TableCell>
                    <TableCell
                      role="cell"
                      className="whitespace-normal max-lg:col-span-2 max-lg:p-0 lg:w-[34%] lg:min-w-40"
                    >
                      <RequestTiming row={row} scale={timingScale} />
                    </TableCell>
                    <TableCell
                      role="cell"
                      className={
                        row.data.error
                          ? 'whitespace-normal max-lg:col-span-2 max-lg:p-0'
                          : 'max-lg:hidden'
                      }
                    >
                      {row.data.error && (
                        <details>
                          <summary className="cursor-pointer text-muted-foreground">
                            Details
                          </summary>
                          <p className="mt-1 [overflow-wrap:anywhere]">
                            {requestOutcome(row) === 'cancelled'
                              ? 'The client cancelled this request before it finished.'
                              : row.data.error}
                          </p>
                        </details>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="text-xs text-muted-foreground">
              {visible.length} of {rows.length} recent requests
            </p>
          </>
        ) : !failure ? (
          <Empty
            title={
              hasFilters ? 'No requests match these filters' : 'No requests yet'
            }
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

/** Inspection for a request in the global Events timeline. The underlying
 * row is already fetched by the timeline: opening this never starts a request. */
export function RequestInspection({
  open,
  row,
  state,
  deploymentName,
  close,
}: {
  open: boolean;
  row?: HistoryRequest;
  state: 'loading' | 'loaded' | 'error';
  deploymentName?: string;
  close: () => void;
}) {
  const mobile = useIsMobile();
  const name = row?.data.model_alias || deploymentName;
  return (
    <Sheet open={open} onOpenChange={(next) => !next && close()}>
      <SheetContent
        side={mobile ? 'bottom' : 'right'}
        className="max-h-dvh overflow-y-auto text-sm sm:!max-w-lg"
      >
        <SheetHeader className="pr-12">
          <SheetTitle>Request details</SheetTitle>
          <SheetDescription className="[overflow-wrap:anywhere]">
            {name || 'Inference request'}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-4 px-6 pb-6">
          {row ? (
            <>
              <dl className="grid grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] items-start gap-3">
                <dt className="text-muted-foreground">Time</dt>
                <dd>{timestamp(row.ts)}</dd>
                <dt className="text-muted-foreground">Outcome</dt>
                <dd>
                  <RequestOutcome row={row} />
                </dd>
                <dt className="text-muted-foreground">Prompt tokens</dt>
                <dd>
                  <TokenCount
                    value={row.data.prompt_tokens}
                    cached={row.data.cached_prompt_tokens}
                  />
                </dd>
                <dt className="text-muted-foreground">Output tokens</dt>
                <dd>
                  <TokenCount value={row.data.output_tokens} />
                </dd>
                <dt className="text-muted-foreground">Timing</dt>
                <dd>
                  <RequestTiming
                    row={row}
                    scale={requestPhases(row)?.total ?? 0}
                  />
                </dd>
              </dl>
              {row.data.error && (
                <p className="text-muted-foreground [overflow-wrap:anywhere]">
                  {requestOutcome(row) === 'cancelled'
                    ? 'The client cancelled this request before it finished.'
                    : row.data.error}
                </p>
              )}
            </>
          ) : (
            <p role="status" className="text-muted-foreground">
              {state === 'loading'
                ? 'Loading request details…'
                : state === 'error'
                  ? 'Request history could not refresh.'
                  : 'This request is no longer in recent history.'}
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function RowLabel({ children }: { children: string }) {
  return (
    <span className="block text-muted-foreground lg:hidden">{children}</span>
  );
}

function TokenCount({
  value,
  cached,
}: {
  value?: number | null;
  cached?: number | null;
}) {
  if (value == null) {
    return <span className="text-muted-foreground">Not reported</span>;
  }
  return (
    <>
      {number(value, 0)}
      {cached != null && cached >= 0 && cached <= value && (
        <span className="text-muted-foreground">
          {' '}
          ({number(cached, 0)} cached)
        </span>
      )}
    </>
  );
}

function RequestTiming({ row, scale }: { row: HistoryRequest; scale: number }) {
  const phases = requestPhases(row);
  return (
    <div className="space-y-1 tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        {phases && (
          <span className="text-muted-foreground">
            <span className="sr-only">Before first token: </span>
            {requestDuration(phases.first)}
            <span aria-hidden="true"> + </span>
            <span className="sr-only">; After first token: </span>
            {requestDuration(phases.after)}
          </span>
        )}
        <strong className="ms-auto font-semibold">
          <span className="sr-only">Total time: </span>
          {requestDuration(row.data.latency)}
        </strong>
      </div>
      {phases && scale > 0 && (
        <div
          aria-hidden="true"
          className="flex h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <span
            className="bg-primary"
            style={{ width: `${(100 * phases.first) / scale}%` }}
          />
          <span
            className="bg-chart-2"
            style={{ width: `${(100 * phases.after) / scale}%` }}
          />
        </div>
      )}
    </div>
  );
}
