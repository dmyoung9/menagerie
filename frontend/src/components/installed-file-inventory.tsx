import { ModelRemoval } from '@/ModelRemoval';
import { useFileFitSnapshot } from '@/hooks/use-file-fit-snapshot';
import { useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import {
  FileEntriesTable,
  FileEntryRow,
  InventoryFilter,
  InventoryFilters,
  InventorySelectionBar,
} from './file-inventory-view';
import { useConfirmation } from '@/hooks/use-confirmation';
import { bytes } from '@/lib/formatters';
import { detectQuant } from '@/repository-model';
import { readApi, message } from '@/ui';
import type { Artifact, HostSnapshot } from '@/types';
import {
  installedWeightFit,
  type RepositoryWeightFitOptions,
} from '@/variant-fit';
import {
  RepositoryFitBadge,
  RepositoryFitLegend,
} from './repository-fit-badge';
import * as d from '@/decode';

const preview = d.object({
  allowed: d.array(d.object({ id: d.string, name: d.string, bytes: d.number })),
  blocked: d.array(
    d.object({
      id: d.string,
      name: d.string,
      reason: d.string,
      deployments: d.optional(
        d.array(d.object({ id: d.string, name: d.string })),
      ),
    }),
  ),
  token: d.string,
});
const result = d.object({
  removed: d.number,
  bytes: d.number,
  skipped: d.number,
});
type Row = {
  id: string;
  name: string;
  role: string;
  size: number | null;
  quant: string;
  parts?: string[];
  selectable: boolean;
};
const columns = [
  ['name', 'File'],
  ['role', 'Type'],
  ['quant', 'Quantization'],
  ['size', 'Size'],
] as const;

export function InstalledFileInventory({
  model,
  refresh,
  modelDeleted,
  host,
  fitOptions,
}: {
  model: Artifact;
  host?: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
  refresh: () => void;
  modelDeleted: () => void;
}) {
  const [search, setSearch] = useState('');
  const [role, setRole] = useState('');
  const [quant, setQuant] = useState('');
  const [sort, setSort] = useState<{
    key: (typeof columns)[number][0];
    desc: boolean;
  }>({ key: 'name', desc: false });
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [usedBy, setUsedBy] = useState<{ id: string; name: string }[]>([]);
  const { confirm, confirmation } = useConfirmation();
  const rows = useMemo(() => {
    const entries: Row[] = [];
    if (!model.storage_missing?.length) {
      const parts = model.weight_files ?? [];
      entries.push({
        id: 'weights',
        name:
          parts.length === 1
            ? parts[0]
            : parts.length > 1
              ? model.name + ' · ' + parts.length + ' weight files'
              : model.name,
        parts: parts.length > 1 ? parts : undefined,
        role: 'Model weights',
        size: model.size_bytes ?? null,
        quant: detectQuant(parts[0] ?? model.name),
        selectable: false,
      });
    }
    for (const file of model.companion_files ?? []) {
      if (file.status !== 'downloaded') continue;
      entries.push({
        id: file.id ?? file.name,
        name: file.name,
        role:
          file.role === 'draft-head'
            ? 'Drafting head candidate'
            : 'Projector candidate',
        size: file.size_bytes ?? null,
        quant: detectQuant(file.name),
        selectable: !!file.id,
      });
    }
    return entries;
  }, [model]);
  const fitSnapshot = useFileFitSnapshot(
    model.id,
    host,
    fitOptions?.gpuHeadroomMiB,
    fitOptions?.sampleSeconds,
  );
  const fit = installedWeightFit(model, fitSnapshot?.host, {
    ...fitOptions,
    now: fitSnapshot?.checkedAt,
  });
  const shown = rows
    .filter(
      (r) =>
        (!role || r.role === role) &&
        (!quant || r.quant === quant) &&
        (!search.trim() ||
          [r.name, ...(r.parts ?? [])].some((name) =>
            name.toLowerCase().includes(search.trim().toLowerCase()),
          )),
    )
    .sort((a, b) => {
      const k = sort.key;
      const cmp =
        k === 'size'
          ? (a.size ?? -1) - (b.size ?? -1)
          : a[k].localeCompare(b[k], undefined, { numeric: true });
      return sort.desc ? -cmp : cmp;
    });
  const valid = selected.filter((id) =>
    rows.some((r) => r.id === id && r.selectable),
  );
  const visible = shown.filter((r) => r.selectable).map((r) => r.id);
  const all = visible.length > 0 && visible.every((id) => valid.includes(id));
  const partial = !all && visible.some((id) => valid.includes(id));
  const hidden = valid.filter((id) => !visible.includes(id)).length;
  const endpoint = '/api/models/' + encodeURIComponent(model.id) + '/storage';
  function update(id: string, checked: boolean) {
    setSelected((items) =>
      checked ? [...new Set([...items, id])] : items.filter((x) => x !== id),
    );
  }
  async function remove(ids: string[]) {
    if (!ids.length || busy) return;
    setBusy(true);
    setError('');
    setUsedBy([]);
    setNotice('');
    try {
      const plan = await readApi(endpoint + '/file-removal', preview, ids);
      const blocked = plan.blocked.map((row) => row.name + ': ' + row.reason);
      setUsedBy([
        ...new Map(
          plan.blocked.flatMap((row) =>
            (row.deployments ?? []).map((owner) => [owner.id, owner] as const),
          ),
        ).values(),
      ]);
      if (!plan.allowed.length) {
        setError(blocked.join(' ') || 'No selected files can be removed.');
        return;
      }
      const allowed = plan.allowed.map((row) => row.name);
      const reclaimableBytes = plan.allowed.reduce(
        (sum, row) => sum + row.bytes,
        0,
      );
      const review =
        'Delete ' +
        allowed.join(', ') +
        (reclaimableBytes ? ' and free ' + bytes(reclaimableBytes) : '') +
        '?' +
        (!reclaimableBytes ? ' This won’t free disk space.' : '') +
        (blocked.length
          ? ' These files will be kept: ' + blocked.join(' ')
          : '');
      if (
        !(await confirm(
          review,
          'Delete ' +
            allowed.length +
            (allowed.length === 1 ? ' file entry' : ' file entries'),
        ))
      )
        return;
      const removed = await readApi(
        endpoint + '/remove-files?token=' + encodeURIComponent(plan.token),
        result,
        ids,
      );
      setSelected((items) =>
        items.filter((id) => !plan.allowed.some((row) => row.id === id)),
      );
      setNotice(
        (removed.bytes
          ? 'Freed ' + bytes(removed.bytes) + '.'
          : removed.removed
            ? 'Removed the selected files from this model. No disk space was freed.'
            : 'No files were removed.') +
          (blocked.length
            ? ' Files that could not be removed were kept.'
            : '') +
          (removed.skipped ? ' Some files changed and were not removed.' : ''),
      );
      refresh();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="space-y-3" aria-label="Files on this machine">
      {confirmation}
      <InventoryFilters
        search={search}
        searchLabel="Filename"
        setSearch={setSearch}
        active={!!(search || role || quant)}
        onClear={() => {
          setSearch('');
          setRole('');
          setQuant('');
        }}
      >
        <InventoryFilter
          label="File type"
          value={role}
          options={[
            ['', 'All types'],
            ...[...new Set(rows.map((r) => r.role))].map(
              (k) => [k, k] as const,
            ),
          ]}
          onChange={setRole}
        />
        <InventoryFilter
          label="Quantization"
          value={quant}
          options={[
            ['', 'All quants'],
            ...[...new Set(rows.map((r) => r.quant))].map(
              (k) => [k, k] as const,
            ),
          ]}
          onChange={setQuant}
        />
      </InventoryFilters>
      {fit.kind !== 'not-applicable' && <RepositoryFitLegend />}
      {valid.length > 0 && (
        <InventorySelectionBar
          summary={
            <>
              {valid.length} selected
              {hidden > 0 && ' · ' + hidden + ' outside current filters'}
            </>
          }
          onClear={() => setSelected([])}
        >
          <Button
            variant="destructive"
            size="sm"
            disabled={busy}
            onClick={() => void remove(valid)}
          >
            Delete selected
          </Button>
        </InventorySelectionBar>
      )}
      <FileEntriesTable
        label="Installed model files"
        columns={columns}
        sort={sort}
        onSort={(key, desc) =>
          setSort((s) => ({ key, desc: desc ?? (s.key === key && !s.desc) }))
        }
        selection={{
          checked: all,
          partial,
          disabled: !visible.length || busy,
          onChange: (value) =>
            setSelected((items) =>
              value
                ? [...new Set([...items, ...visible])]
                : items.filter((id) => !visible.includes(id)),
            ),
        }}
      >
        {shown.map((row) => (
          <FileEntryRow
            key={row.id}
            selection={
              row.selectable
                ? {
                    label: 'Select ' + row.name,
                    checked: valid.includes(row.id),
                    disabled: busy,
                    onChange: (v) => update(row.id, v),
                  }
                : undefined
            }
            name={
              <>
                <strong>{row.name}</strong>
                {row.parts && (
                  <ul className="mt-1 text-xs text-muted-foreground">
                    {row.parts.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                )}
              </>
            }
            role={row.role}
            quant={
              <RepositoryFitBadge
                quant={row.quant}
                estimate={row.id === 'weights' ? fit.kind : undefined}
                reason={row.id === 'weights' ? fit.reason : undefined}
                showUnavailable={row.id === 'weights' && fit.kind === 'unknown'}
              />
            }
            quantUnavailable={
              row.quant === 'Unknown' &&
              !(row.id === 'weights' && fit.kind !== 'not-applicable')
            }
            size={bytes(row.size)}
            actions={
              row.id === 'weights' && model.source === 'huggingface' ? (
                <ModelRemoval
                  model={model}
                  removed={modelDeleted}
                  disabled={busy}
                  iconLabel={`Delete ${row.name}`}
                />
              ) : (
                row.selectable && (
                  <Button
                    variant="destructive"
                    size="icon-sm"
                    aria-label={'Delete ' + row.name}
                    title={'Delete ' + row.name}
                    disabled={busy}
                    onClick={() => void remove([row.id])}
                  >
                    <Trash2 />
                  </Button>
                )
              )
            }
          />
        ))}
        {!shown.length && (
          <TableRow>
            <TableCell colSpan={6}>
              {rows.length
                ? 'No files match these filters.'
                : 'No files downloaded.'}
            </TableCell>
          </TableRow>
        )}
      </FileEntriesTable>
      <p className="text-xs text-muted-foreground">
        {shown.length} of {rows.length} file entries
      </p>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {usedBy.length > 0 && (
        <ul
          aria-label="Deployments using these files"
          className="space-y-1 text-sm"
        >
          {usedBy.map(({ id, name }) => (
            <li key={id}>
              <a
                href={`#/deployments/${encodeURIComponent(id)}/configuration`}
                className="text-primary underline underline-offset-2"
              >
                Configure {name}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
