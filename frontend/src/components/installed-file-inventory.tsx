import { useMemo, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { FileInventoryTable, FileTypeChip } from './file-inventory';
import { useConfirmation } from '@/hooks/use-confirmation';
import { bytes } from '@/lib/formatters';
import { detectQuant } from '@/repository-model';
import { readApi, message } from '@/ui';
import type { Artifact } from '@/types';
import * as d from '@/decode';

const preview = d.object({
  allowed: d.array(d.object({ id: d.string, name: d.string, bytes: d.number })),
  blocked: d.array(
    d.object({ id: d.string, name: d.string, reason: d.string }),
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
}: {
  model: Artifact;
  refresh: () => void;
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
        selectable: model.source === 'huggingface',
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
    setNotice('');
    try {
      const plan = await readApi(endpoint + '/file-removal', preview, ids);
      const blocked = plan.blocked.map((row) => row.name + ': ' + row.reason);
      if (!plan.allowed.length) {
        setError(blocked.join(' ') || 'No selected files can be removed.');
        return;
      }
      const allowed = plan.allowed.map((row) => row.name);
      const size = bytes(plan.allowed.reduce((sum, row) => sum + row.bytes, 0));
      const review =
        'Delete ' +
        allowed.join(', ') +
        ' and free ' +
        size +
        '?' +
        (plan.allowed.some((row) => row.id === 'weights')
          ? ' Deployments stay saved but need the weights again to run.'
          : '') +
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
        'Freed ' +
          bytes(removed.bytes) +
          '.' +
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
      <div className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1 text-xs flex-1 min-w-36">
          Filename
          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter files…"
          />
        </label>
        <label className="grid gap-1 text-xs">
          File type
          <NativeSelect value={role} onChange={(e) => setRole(e.target.value)}>
            <NativeSelectOption value="">All types</NativeSelectOption>
            {[...new Set(rows.map((r) => r.role))].map((k) => (
              <NativeSelectOption key={k}>{k}</NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <label className="grid gap-1 text-xs">
          Quantization
          <NativeSelect
            value={quant}
            onChange={(e) => setQuant(e.target.value)}
          >
            <NativeSelectOption value="">All quants</NativeSelectOption>
            {[...new Set(rows.map((r) => r.quant))].map((k) => (
              <NativeSelectOption key={k}>{k}</NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
        <Button
          variant="outline"
          disabled={!search && !role && !quant}
          onClick={() => {
            setSearch('');
            setRole('');
            setQuant('');
          }}
        >
          Clear filters
        </Button>
      </div>
      {valid.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border p-2">
          <span role="status">
            {valid.length} selected
            {hidden > 0 && ' · ' + hidden + ' outside current filters'}
          </span>
          <Button variant="ghost" onClick={() => setSelected([])}>
            Clear selection
          </Button>
          <Button
            className="ms-auto"
            variant="destructive"
            disabled={busy}
            onClick={() => void remove(valid)}
          >
            Delete selected
          </Button>
        </div>
      )}
      <FileInventoryTable label="Installed model files">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <Checkbox
                aria-label="Select all visible files"
                checked={all}
                indeterminate={partial}
                disabled={!visible.length || busy}
                onCheckedChange={(value) =>
                  setSelected((items) =>
                    value
                      ? [...new Set([...items, ...visible])]
                      : items.filter((id) => !visible.includes(id)),
                  )
                }
              />
            </TableHead>
            {columns.map(([key, label]) => (
              <TableHead
                key={key}
                aria-sort={
                  sort.key === key
                    ? sort.desc
                      ? 'descending'
                      : 'ascending'
                    : 'none'
                }
                className={key === 'size' ? 'text-right' : undefined}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    setSort((s) => ({
                      key,
                      desc: s.key === key ? !s.desc : false,
                    }))
                  }
                >
                  {label}
                  {sort.key === key && (sort.desc ? ' ↓' : ' ↑')}
                </Button>
              </TableHead>
            ))}
            <TableHead className="w-12">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((row) => (
            <TableRow
              key={row.id}
              data-state={valid.includes(row.id) ? 'selected' : undefined}
            >
              <TableCell>
                {row.selectable && (
                  <Checkbox
                    aria-label={'Select ' + row.name}
                    checked={valid.includes(row.id)}
                    disabled={busy}
                    onCheckedChange={(v) => update(row.id, v)}
                  />
                )}
              </TableCell>
              <TableCell className="whitespace-normal break-words">
                <strong>{row.name}</strong>
                {row.parts && (
                  <ul className="mt-1 text-xs text-muted-foreground">
                    {row.parts.map((n) => (
                      <li key={n}>{n}</li>
                    ))}
                  </ul>
                )}
              </TableCell>
              <TableCell>
                <FileTypeChip role={row.role} />
              </TableCell>
              <TableCell>{row.quant === 'Unknown' ? '—' : row.quant}</TableCell>
              <TableCell className="text-right tabular-nums">
                {bytes(row.size)}
              </TableCell>
              <TableCell>
                {row.selectable && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-destructive"
                    aria-label={'Delete ' + row.name}
                    title={'Delete ' + row.name}
                    disabled={busy}
                    onClick={() => void remove([row.id])}
                  >
                    <Trash2 />
                  </Button>
                )}
              </TableCell>
            </TableRow>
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
        </TableBody>
      </FileInventoryTable>
      <p className="text-xs text-muted-foreground">
        {shown.length} of {rows.length} file entries
      </p>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </section>
  );
}
