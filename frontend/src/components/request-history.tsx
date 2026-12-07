import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronRight, X } from 'lucide-react';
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
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Empty, readApi, message, number } from '@/ui';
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
import { useIsMobile } from '@/hooks/use-mobile';
import { historyRequest } from '@/contracts';
import { array } from '@/decode';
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
}: {
  deploymentId?: string;
  deployments?: Deployment[];
}) {
  const [loaded, setLoaded] = useState<{
    scope?: string;
    rows: HistoryRequest[];
  }>();
  const [error, setError] = useState<{ scope?: string; text: string }>();
  const [selected, setSelected] = useState<{
    scope?: string;
    row: HistoryRequest;
  }>();
  const [search, setSearch] = useState('');
  const [model, setModel] = useState('');
  const [outcome, setOutcome] = useState('');
  const [windowSeconds, setWindowSeconds] = useState('');
  const [sort, setSort] = useState<{ field: RequestSortField; desc: boolean }>({
    field: 'ts',
    desc: true,
  });
  const trigger = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const mobile = useIsMobile();
  const rows = loaded?.scope === deploymentId ? (loaded?.rows ?? []) : [];
  const failure = error?.scope === deploymentId ? error?.text : undefined;
  const drawerRow =
    selected?.scope === deploymentId ? selected?.row : undefined;
  const isGlobal = !deploymentId;

  useEffect(() => {
    let alive = true;
    let busy = false;
    async function load() {
      if (busy) return;
      busy = true;
      try {
        const data = await readApi(
          '/api/history/requests' +
            (deploymentId
              ? `?deployment_id=${encodeURIComponent(deploymentId)}`
              : ''),
          array(historyRequest),
        );
        if (alive) {
          setLoaded({ scope: deploymentId, rows: data });
          setError(undefined);
        }
      } catch (e) {
        if (alive) setError({ scope: deploymentId, text: message(e) });
      } finally {
        busy = false;
      }
    }
    void load();
    const timer = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [deploymentId]);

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
  const loading = !failure && (!loaded || loaded.scope !== deploymentId);

  function sortBy(field: RequestSortField) {
    setSort((prev) => ({
      field,
      desc: prev.field === field ? !prev.desc : true,
    }));
  }
  const header = (field: RequestSortField, numeric = false) => (
    <TableHead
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
              ref={searchInput}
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
            <Table aria-label="Requests">
              <TableHeader>
                <TableRow>
                  {header('ts')}
                  <TableHead>Model</TableHead>
                  {header('ttft', true)}
                  {header('latency', true)}
                  {header('output_tokens', true)}
                  <TableHead>Outcome</TableHead>
                  <TableHead>
                    <span className="sr-only">Details</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visible.map((row) => (
                  <TableRow key={row.id}>
                    <TableCell>{timestamp(row.ts)}</TableCell>
                    <TableCell>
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
                    <TableCell className="text-right tabular-nums">
                      {requestDuration(row.data.ttft)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {requestDuration(row.data.latency)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {number(row.data.output_tokens, 0)}
                    </TableCell>
                    <TableCell>
                      <RequestOutcome row={row} />
                    </TableCell>
                    <TableCell className="text-center">
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label={`View request ${row.id}`}
                        onClick={(e) => {
                          trigger.current = e.currentTarget;
                          setSelected({ scope: deploymentId, row });
                        }}
                      >
                        <ChevronRight />
                      </Button>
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
        <Drawer
          open={!!drawerRow}
          swipeDirection={mobile ? 'down' : 'right'}
          onOpenChange={(open) => {
            if (!open) setSelected(undefined);
          }}
        >
          {drawerRow && (
            <DrawerContent
              finalFocus={() =>
                trigger.current?.isConnected
                  ? trigger.current
                  : searchInput.current
              }
            >
              <DrawerHeader>
                <div className="flex items-start justify-between gap-2">
                  <DrawerTitle>Request details</DrawerTitle>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Close request details"
                    onClick={() => setSelected(undefined)}
                  >
                    <X />
                  </Button>
                </div>
                <DrawerDescription>
                  {modelName(drawerRow)} · {timestamp(drawerRow.ts)}
                </DrawerDescription>
              </DrawerHeader>
              <RequestTrace row={drawerRow} />
            </DrawerContent>
          )}
        </Drawer>
      </CardContent>
    </Card>
  );
}

function RequestTrace({ row }: { row: HistoryRequest }) {
  const phases = requestPhases(row);
  const outcome = requestOutcome(row);
  return (
    <div className="min-h-0 space-y-5 overflow-auto p-5">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 select-all break-all font-mono text-xs text-muted-foreground">
          {row.id}
        </span>
        <RequestOutcome row={row} />
      </div>
      <dl className="grid grid-cols-3 gap-2">
        {(
          [
            ['First token', requestDuration(row.data.ttft)],
            ['Total time', requestDuration(row.data.latency)],
            ['Output tokens', number(row.data.output_tokens, 0)],
          ] as const
        ).map(([label, value]) => (
          <div className="rounded-md border p-3" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1 font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {phases && (
        <section aria-label="Request timing" className="space-y-3">
          <div
            className="flex h-2 overflow-hidden rounded bg-muted"
            aria-hidden="true"
          >
            <span
              className="bg-primary"
              style={{ width: `${phases.percent}%` }}
            />
            <span className="flex-1 bg-chart-2" />
          </div>
          <dl className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <dt>Before first token</dt>
              <dd className="font-medium tabular-nums">
                {requestDuration(phases.first)}
              </dd>
            </div>
            <div>
              <dt>After first token</dt>
              <dd className="font-medium tabular-nums">
                {requestDuration(phases.after)}
              </dd>
            </div>
          </dl>
        </section>
      )}
      {outcome === 'cancelled' ? (
        <p>The client cancelled this request before it finished.</p>
      ) : row.data.error ? (
        <section
          aria-label="Error details"
          className="space-y-1 rounded-md border p-3"
        >
          <h3 className="font-semibold">Error</h3>
          <p className="break-words text-destructive">{row.data.error}</p>
        </section>
      ) : null}
    </div>
  );
}
