import { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import {
  measuredMemoryPlacement,
  type MemoryPlacement,
} from '../memory-placement';
import type { Deployment } from '../types';

const groups = [
  {
    name: 'Weights',
    color: 'bg-emerald-500',
    keys: ['weightsBytes', 'mappedWeightsBytes'],
  },
  {
    name: 'Context / cache',
    color: 'bg-violet-400',
    keys: ['contextBytes', 'kvBytes', 'draftKvBytes'],
  },
  {
    name: 'Compute',
    color: 'bg-amber-400',
    keys: [
      'computeBytes',
      'pinnedComputeBytes',
      'draftComputeBytes',
      'pinnedDraftComputeBytes',
      'projectorComputeBytes',
    ],
  },
] as const;

function allocation(bytes: number) {
  if (bytes === 0) return '0 MiB';
  const mib = bytes / 1024 ** 2;
  return mib < 1024
    ? `${Math.round(mib)} MiB`
    : `${(mib / 1024).toFixed(1)} GiB`;
}

function deviceSummary(placement: MemoryPlacement, kind: 'device' | 'host') {
  const devices = placement.devices.filter((device) => device.kind === kind);
  return groups.map(({ name, color, keys }) => {
    const reported = devices.flatMap((device) =>
      keys.flatMap((key) => (device[key] === undefined ? [] : [device[key]])),
    );
    return {
      name,
      color,
      bytes: reported.length
        ? reported.reduce((sum, count) => sum + count, 0)
        : undefined,
    };
  });
}

export function OverviewPlacement({
  deployments,
  delayed,
}: {
  deployments: Deployment[];
  delayed: boolean;
}) {
  const [pinned, setPinned] = useState<string | null>(null);
  const loaded = deployments
    .filter((row) => row.runtime_observation?.residency === 'resident')
    .sort(
      (left, right) =>
        left.name.localeCompare(right.name) || left.id.localeCompare(right.id),
    );
  // Stable order among equally active models; never follow the fastest or
  // latest token reading as concurrent streams alternate.
  const automatic = loaded.find((row) => (row.inflight ?? 0) > 0) ?? loaded[0];
  const manual = loaded.find((row) => row.id === pinned);
  const selected = manual ?? automatic;
  const placement = measuredMemoryPlacement(selected?.runtime_observation);
  const summaries = placement
    ? ([
        ['GPU VRAM', deviceSummary(placement, 'device')],
        ['System RAM', deviceSummary(placement, 'host')],
      ] as const)
    : [];
  const total = (entries: ReturnType<typeof deviceSummary>) =>
    entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
  const scale = Math.max(1, ...summaries.map(([, entries]) => total(entries)));
  const partial =
    placement?.layers && placement.layers.gpu < placement.layers.total;
  return (
    <section
      aria-label="Model placement"
      className="col-span-full min-w-0 border-t px-4 py-3"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h3 className="font-heading font-semibold">Model placement</h3>
          {loaded.length > 1 ? (
            <>
              <NativeSelect
                aria-label="Loaded model placement"
                className="h-7 max-w-54 text-xs"
                value={manual?.id ?? ''}
                onChange={(event) => setPinned(event.target.value || null)}
              >
                <NativeSelectOption value="">
                  Auto · {automatic.name}
                </NativeSelectOption>
                {loaded.map((row) => (
                  <NativeSelectOption value={row.id} key={row.id}>
                    {row.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <span className="text-xs text-muted-foreground">
                {loaded.length} loaded
              </span>
            </>
          ) : selected ? (
            <Badge
              variant="outline"
              className="max-w-52 truncate"
              title={selected.name}
            >
              {selected.name}
            </Badge>
          ) : null}
          {delayed && (
            <Badge variant="outline">
              {placement ? 'Last reported' : 'Updating'}
            </Badge>
          )}
        </div>
        {selected && (
          <a
            href={'#/deployments/' + selected.id}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline"
          >
            Placement details <ArrowUpRight size={13} aria-hidden="true" />
          </a>
        )}
      </div>
      {placement ? (
        <>
          <div className="grid grid-cols-2 gap-2.5">
            {summaries.map(([label, entries]) => (
              <div
                key={label}
                className="min-w-0 rounded-md border bg-muted/30 px-2.5 py-2"
              >
                <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 text-xs font-semibold">
                  <span>{label}</span>
                  <span className="font-heading whitespace-nowrap tabular-nums">
                    {entries.some((entry) => entry.bytes !== undefined)
                      ? allocation(total(entries))
                      : 'Not reported'}
                  </span>
                </div>
                <div
                  aria-hidden="true"
                  className="my-2 flex h-1.5 overflow-hidden rounded-sm bg-background"
                >
                  {entries.map((entry) =>
                    entry.bytes ? (
                      <span
                        className={entry.color}
                        key={entry.name}
                        style={{ width: (entry.bytes / scale) * 100 + '%' }}
                      />
                    ) : null,
                  )}
                </div>
                <dl className="flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-muted-foreground tabular-nums">
                  {entries.map((entry) => (
                    <div key={entry.name} className="flex items-baseline gap-1">
                      <dt className="inline-flex items-center gap-1">
                        <span
                          aria-hidden="true"
                          className={'size-1.5 rounded-xs ' + entry.color}
                        />
                        {entry.name}
                      </dt>
                      <dd className="font-medium text-foreground">
                        {entry.bytes !== undefined
                          ? allocation(entry.bytes)
                          : '—'}
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
            {placement.layers && (
              <p className={partial ? 'font-semibold text-amber-300' : ''}>
                {placement.layers.gpu} / {placement.layers.total} layers on GPU
                {partial && ' · Partial CPU offload'}
              </p>
            )}
            <p>Model allocations only · — means not reported</p>
          </div>
        </>
      ) : (
        <p className="flex min-h-10 items-center text-xs text-muted-foreground">
          {delayed
            ? 'Waiting for current placement readings.'
            : selected
              ? 'This loaded model has no reported placement breakdown.'
              : 'Load a model to see where its memory is allocated.'}
        </p>
      )}
    </section>
  );
}
