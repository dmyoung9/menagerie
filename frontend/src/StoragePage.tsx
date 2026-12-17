import { AlertTriangle, ChevronDown } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import * as d from '@/decode';
import { useConfirmation } from '@/hooks/use-confirmation';
import { bytes } from '@/lib/formatters';
import { ModelRemoval } from '@/ModelRemoval';
import { api, message, readApi } from '@/ui';

const item = d.object({
  id: d.string,
  category: d.string,
  kind: d.string,
  label: d.string,
  description: d.optional(d.nullable(d.string)),
  bytes: d.number,
  file_count: d.number,
  files: d.array(d.string),
  used_by: d.optional(d.array(d.string)),
  model_id: d.optional(d.nullable(d.string)),
  runtime_id: d.optional(d.nullable(d.string)),
  file_id: d.optional(d.nullable(d.string)),
});
const summary = d.object({
  categories: d.array(
    d.object({ id: d.string, bytes: d.number, complete: d.boolean }),
  ),
  items: d.optional(d.array(item)),
  volume: d.object({
    total_bytes: d.nullable(d.number),
    free_bytes: d.nullable(d.number),
  }),
});
const reviewModel = d.object({
  token: d.string,
  bytes: d.number,
  deployments: d.array(d.string),
  will_stop: d.array(d.string),
});
const reviewCompanion = d.object({
  token: d.string,
  allowed: d.array(d.object({ bytes: d.number })),
  blocked: d.array(d.object({ reason: d.string })),
});
const removal = d.object({
  bytes: d.number,
  skipped: d.number,
  deployments_removed: d.optional(d.array(d.string)),
  model_removed: d.optional(d.boolean),
});
const cacheReview = d.object({
  token: d.string,
  bytes: d.number,
  files: d.array(d.string),
});
const cleanupBlock = d.object({ label: d.string, reason: d.string });
const cleanupReview = d.object({
  token: d.string,
  targets: d.array(
    d.object({
      id: d.string,
      type: d.string,
      label: d.string,
      bytes: d.number,
      deployments: d.array(d.string),
    }),
  ),
  blocked: d.array(cleanupBlock),
});
const cleanupResult = d.object({
  removed: d.number,
  bytes: d.number,
  errors: d.array(cleanupBlock),
});
const sections = [
  {
    id: 'models',
    short: 'Models',
    title: 'Model files and companions',
    help: 'Includes unfinished downloads that are still on disk.',
    color: 'border-emerald-700/65 bg-emerald-900/25',
  },
  {
    id: 'engines',
    short: 'Engines',
    title: 'Engine files',
    help: 'Installed inference engines, including builds kept for specific deployments.',
    color: 'border-violet-700/65 bg-violet-900/25',
  },
  {
    id: 'cache',
    short: 'Cache',
    title: 'Cache',
    help: 'Files Menagerie recreates to speed up browsing and startup.',
    color: 'border-sky-700/65 bg-sky-900/25',
  },
] as const;
type Section = (typeof sections)[number]['id'];
type Item = ReturnType<typeof item>;

export function StoragePage() {
  const [data, setData] = useState<ReturnType<typeof summary> | null>(null);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [cleanup, setCleanup] = useState<ReturnType<
    typeof cleanupReview
  > | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [cleanupErrors, setCleanupErrors] = useState<
    ReturnType<typeof cleanupBlock>[]
  >([]);
  const seq = useRef(0);
  const details = useRef<Partial<Record<Section, HTMLDetailsElement>>>({});
  const pendingSection = useRef<Section | null>(null);
  const { confirm, confirmation } = useConfirmation();
  const load = useCallback(async () => {
    const run = ++seq.current;
    setBusy(true);
    setError('');
    try {
      const next = await readApi('/api/storage', summary);
      if (seq.current === run) setData(next);
    } catch (err) {
      if (seq.current === run) setError(message(err));
    } finally {
      if (seq.current === run) setBusy(false);
    }
  }, []);
  const invalidate = useCallback(() => {
    seq.current++;
  }, []);
  useEffect(() => {
    void load();
    return invalidate;
  }, [invalidate, load]);

  const reveal = useCallback((id: Section) => {
    const section = details.current[id];
    if (section) {
      section.open = true;
      section.querySelector('summary')?.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'nearest' });
    }
  }, []);
  useEffect(() => {
    if (!query && pendingSection.current) {
      reveal(pendingSection.current);
      pendingSection.current = null;
    }
  }, [query, reveal]);
  function openSection(id: Section) {
    if (query) {
      pendingSection.current = id;
      setQuery('');
    } else reveal(id);
  }

  async function reviewCleanup() {
    setWorking('cleanup-review');
    setActionError('');
    setNotice('');
    setCleanupErrors([]);
    setChecked([]);
    try {
      setCleanup(await readApi('/api/storage/model-cleanup', cleanupReview));
    } catch (err) {
      setActionError(message(err));
    } finally {
      setWorking(null);
    }
  }

  async function applyCleanup() {
    if (!cleanup || working || !checked.length) return;
    setWorking('cleanup-apply');
    try {
      const result = await readApi(
        '/api/storage/model-cleanup?token=' + encodeURIComponent(cleanup.token),
        cleanupResult,
        checked,
      );
      setNotice(
        `Removed ${result.removed} ${result.removed === 1 ? 'entry' : 'entries'}. Freed ${bytes(result.bytes)}.`,
      );
      setCleanupErrors(result.errors);
      setCleanup(null);
      await load();
    } catch (err) {
      setActionError(message(err));
      setCleanup(null);
      await load();
    } finally {
      setWorking(null);
    }
  }

  async function act(row: Item) {
    setWorking(row.id);
    setNotice('');
    setActionError('');
    try {
      if (row.model_id && row.kind === 'retained-weights') {
        const path = '/api/storage/models/' + encodeURIComponent(row.model_id);
        const plan = await readApi(path + '/removal', reviewModel);
        if (
          !(await confirm(
            `${row.files.join(', ') || row.label} · ${bytes(plan.bytes)}`,
            'Delete',
            { title: 'Delete files?' },
          ))
        )
          return;
        const outcome = await readApi(
          path + '/remove?token=' + encodeURIComponent(plan.token),
          removal,
          {},
        );
        setNotice(
          outcome.skipped
            ? `Some files could not be deleted. Freed ${bytes(outcome.bytes)}.`
            : `Files deleted. Freed ${bytes(outcome.bytes)}.`,
        );
      } else if (row.kind === 'cached-file' && row.file_id) {
        const path =
          '/api/storage/cached-files/' +
          encodeURIComponent(row.file_id) +
          '/deletion';
        const plan = await readApi(path, cacheReview);
        if (
          !(await confirm(
            plan.files.join(', ') + ' · ' + bytes(plan.bytes),
            'Delete',
            { title: 'Delete this file?' },
          ))
        )
          return;
        const outcome = await readApi(
          path + '?token=' + encodeURIComponent(plan.token),
          removal,
          {},
        );
        setNotice(`File deleted. Freed ${bytes(outcome.bytes)}.`);
      } else if (row.kind === 'companion' && row.file_id) {
        const path = row.model_id
          ? '/api/models/' + encodeURIComponent(row.model_id) + '/storage'
          : '/api/storage/companions/' + encodeURIComponent(row.file_id);
        const selected = [row.file_id];
        const plan = row.model_id
          ? await readApi(path + '/file-removal', reviewCompanion, selected)
          : await readApi(path + '/removal', reviewCompanion);
        if (!plan.allowed.length)
          throw new Error(
            plan.blocked[0]?.reason ?? 'This companion could not be verified.',
          );
        if (
          !(await confirm(
            `Remove “${row.label}” and reclaim ${bytes(plan.allowed[0].bytes)}? The model weights will stay.`,
            'Remove companion',
            { title: 'Review file removal' },
          ))
        )
          return;
        const outcome = await readApi(
          path +
            (row.model_id ? '/remove-files' : '/remove') +
            '?token=' +
            encodeURIComponent(plan.token),
          removal,
          row.model_id ? selected : {},
        );
        setNotice(
          `Removed ${bytes(outcome.bytes)}.${outcome.skipped ? ' A changed file was left in place.' : ''}`,
        );
      } else if (row.runtime_id && row.kind === 'engine') {
        if (
          !(await confirm(
            `Uninstall “${row.label}” and remove its engine files? Menagerie will recheck that no deployment or runtime pool uses this build.`,
            'Uninstall engine',
            { title: 'Review engine removal' },
          ))
        )
          return;
        await api(
          '/api/registry/runtimes/' +
            encodeURIComponent(row.runtime_id) +
            '/delete?remove_files=true',
          {},
        );
        setNotice('Engine files removed.');
      }
      await load();
    } catch (err) {
      setActionError(`${row.label}: ${message(err)}`);
      await load();
    } finally {
      setWorking(null);
    }
  }

  // Registry placeholders from older servers do not occupy disk space.
  const storedItems = (data?.items ?? []).filter((row) => row.bytes > 0);
  const values = new Map(data?.categories.map((row) => [row.id, row.bytes]));
  const total = data?.volume.total_bytes ?? null;
  const free = data?.volume.free_bytes ?? null;
  const measured =
    data?.categories.reduce((sum, row) => sum + row.bytes, 0) ?? 0;
  const other =
    total !== null &&
    free !== null &&
    data?.categories.every((row) => row.complete) &&
    total - free >= measured
      ? total - free - measured
      : null;
  const amount = (id: Section) =>
    (values.get(id) ?? 0) +
    (id === 'models' ? (values.get('partial_downloads') ?? 0) : 0);
  const needle = query.trim().toLocaleLowerCase();

  return (
    <Card className="max-w-5xl">
      {confirmation}
      <AlertDialog
        open={cleanup !== null}
        onOpenChange={(open) => {
          if (!open && working !== 'cleanup-apply') setCleanup(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Select models and files</AlertDialogTitle>
            <AlertDialogDescription>
              {cleanup?.targets.length
                ? checked.length
                  ? `${checked.length} selected · ${bytes(cleanup.targets.filter((row) => checked.includes(row.id)).reduce((sum, row) => sum + row.bytes, 0))}`
                  : 'Choose which models and files to delete.'
                : 'No models or files can be deleted.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="max-h-[45vh] space-y-3 overflow-auto text-sm">
            {!!cleanup?.targets.length && (
              <ul aria-label="Available to delete" className="space-y-2">
                <li className="flex items-center gap-2 pb-2">
                  <Checkbox
                    id="select-all-cleanup"
                    checked={checked.length === cleanup.targets.length}
                    onCheckedChange={(value) =>
                      setChecked(
                        value ? cleanup.targets.map((row) => row.id) : [],
                      )
                    }
                  />
                  <label htmlFor="select-all-cleanup">Select all</label>
                </li>
                {cleanup.targets.map((row) => (
                  <li
                    key={row.type + row.id}
                    className="flex items-start gap-2"
                  >
                    <Checkbox
                      id={`cleanup-${row.id}`}
                      checked={checked.includes(row.id)}
                      onCheckedChange={(value) =>
                        setChecked((current) =>
                          value
                            ? [...current, row.id]
                            : current.filter((id) => id !== row.id),
                        )
                      }
                    />
                    <label htmlFor={`cleanup-${row.id}`}>
                      <strong className="break-all">{row.label}</strong>
                      <span className="block text-muted-foreground">
                        {row.type === 'missing'
                          ? 'Library entry only'
                          : bytes(row.bytes)}
                        {row.deployments.length
                          ? ' · Deletes: ' + row.deployments.join(', ')
                          : ''}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {!!cleanup?.blocked.length && (
              <section>
                <h3 className="font-medium">Not deleted</h3>
                <ul className="space-y-1 text-muted-foreground">
                  {cleanup.blocked.map((row, i) => (
                    <li key={i}>
                      {row.label}: {row.reason}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={working === 'cleanup-apply'}>
              Cancel
            </AlertDialogCancel>
            {!!cleanup?.targets.length && (
              <Button
                variant="destructive"
                onClick={() => void applyCleanup()}
                disabled={working !== null || checked.length === 0}
              >
                {working === 'cleanup-apply'
                  ? 'Deleting…'
                  : `Delete selected (${checked.length})`}
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle>Menagerie storage</CardTitle>
          <Button variant="outline" disabled={busy} onClick={() => void load()}>
            {busy ? 'Checking storage…' : 'Refresh storage'}
          </Button>
        </div>
      </CardHeader>
      <CardContent aria-busy={busy}>
        {error && <p role="alert">Couldn’t check storage: {error}</p>}
        {busy && !data && <Skeleton className="h-40" />}
        {data && (
          <div className="space-y-4">
            <section
              aria-label="Storage drive"
              className="space-y-2 rounded-lg border bg-muted/15 p-3"
            >
              <p>
                <strong>{bytes(free)} free</strong>{' '}
                <span className="text-muted-foreground">of {bytes(total)}</span>
              </p>
              <div
                aria-label="Full drive map"
                className="grid gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(220px,32%)_minmax(88px,13%)]"
              >
                <div className="flex min-w-0 flex-col justify-between gap-1 rounded-md border bg-muted p-2.5">
                  <strong>Other or reserved</strong>
                  <span className="tabular-nums">
                    {other === null ? 'Not measured' : bytes(other)}
                  </span>
                </div>
                <div className="space-y-1.5 rounded-md border p-1.5">
                  <div className="flex flex-wrap justify-between gap-1 px-1 text-sm">
                    <strong>Menagerie</strong>
                    <span className="tabular-nums">{bytes(measured)}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {sections.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => openSection(s.id)}
                        className={`${s.color} ${s.id === 'models' ? 'row-span-2' : ''} flex min-w-0 flex-col justify-between gap-1 rounded-md border p-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring`}
                      >
                        <strong>{s.short}</strong>
                        <span className="tabular-nums">
                          {bytes(amount(s.id))}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex min-w-0 flex-col justify-between gap-1 rounded-md border bg-muted/45 p-2.5">
                  <strong>Free space</strong>
                  <span className="tabular-nums">{bytes(free)}</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Small categories are enlarged so you can tap them. Other or
                reserved includes disk space outside this Menagerie install.
              </p>
            </section>
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              type="search"
              aria-label="Find a file or build"
              placeholder="Find a file or build"
              className="max-w-xs"
            />
            {notice && <p role="status">{notice}</p>}
            {actionError && <p role="alert">{actionError}</p>}
            {!!cleanupErrors.length && (
              <ul
                role="alert"
                aria-label="Entries not removed"
                className="text-sm"
              >
                {cleanupErrors.map((row, i) => (
                  <li key={i}>
                    {row.label}: {row.reason}
                  </li>
                ))}
              </ul>
            )}
            {sections.map((s) => {
              const items = storedItems.filter(
                (row) =>
                  row.category === s.id &&
                  (!needle ||
                    [
                      row.label,
                      row.description ?? '',
                      ...row.files,
                      ...(row.used_by ?? []),
                    ]
                      .join(' ')
                      .toLocaleLowerCase()
                      .includes(needle)),
              );
              if (needle && !items.length) return null;
              return (
                <details
                  key={s.id}
                  ref={(el) => {
                    if (el) details.current[s.id] = el;
                    else delete details.current[s.id];
                  }}
                  open={s.id === 'models' || Boolean(needle)}
                  className="group rounded-lg border"
                >
                  <summary className="flex cursor-pointer list-none items-center gap-2 p-3 focus-visible:outline focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                    <ChevronDown
                      className="size-4 shrink-0 -rotate-90 transition-transform group-open:rotate-0"
                      aria-hidden="true"
                    />
                    <strong className="min-w-0 flex-1">{s.title}</strong>
                    <span className="shrink-0 tabular-nums">
                      {bytes(amount(s.id))}
                    </span>
                  </summary>
                  <div className="space-y-2 border-t p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-muted-foreground">{s.help}</p>
                      {s.id === 'models' && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={working !== null}
                          onClick={() => void reviewCleanup()}
                        >
                          {working === 'cleanup-review'
                            ? 'Checking…'
                            : 'Select models and files…'}
                        </Button>
                      )}
                    </div>
                    {items.length === 0 && (
                      <p className="text-sm text-muted-foreground">
                        {amount(s.id) > 0
                          ? 'File details are not available for this measurement.'
                          : 'Nothing stored here.'}
                      </p>
                    )}
                    {items.map((row) => {
                      const uses = row.used_by?.join(', ');
                      const registered = row.kind === 'weights' && row.model_id;
                      const removeModel =
                        (row.kind === 'retained-weights' && row.model_id) ||
                        ((row.kind === 'companion' ||
                          row.kind === 'cached-file') &&
                          row.file_id);
                      const removeEngine =
                        row.kind === 'engine' && row.runtime_id && !uses;
                      const action = removeModel
                        ? 'Delete…'
                        : removeEngine
                          ? 'Uninstall…'
                          : null;
                      return (
                        <div
                          key={row.id}
                          className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 border-t py-2 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
                        >
                          <div className="min-w-0">
                            <p className="flex items-start gap-1.5 font-medium [overflow-wrap:anywhere]">
                              {row.kind === 'partial' && (
                                <AlertTriangle
                                  className="mt-0.5 size-4 shrink-0 text-amber-400"
                                  aria-label="Unfinished download"
                                />
                              )}
                              {row.label}
                            </p>
                            {row.description && (
                              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                                {row.description}
                              </p>
                            )}
                            {uses && (
                              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                                Used by: {uses}
                              </p>
                            )}
                            {!registered &&
                              !action &&
                              row.kind !== 'partial' && (
                                <p className="text-xs text-muted-foreground">
                                  {uses
                                    ? 'Remove the references listed above before uninstalling.'
                                    : 'Not removable here: no verified individual download or install record.'}
                                </p>
                              )}
                            {row.files.length > 0 && (
                              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                {row.files.join(' · ')}
                              </p>
                            )}
                          </div>
                          <span className="shrink-0 self-start text-right text-sm tabular-nums">
                            {bytes(row.bytes)}
                          </span>
                          {registered && (
                            <div className="col-start-2 justify-self-end sm:col-start-3">
                              <ModelRemoval
                                storage
                                model={{ id: registered, name: row.label }}
                                disabled={working !== null}
                                removed={() => void load()}
                              />
                            </div>
                          )}
                          {action && (
                            <Button
                              size="sm"
                              variant="outline"
                              aria-label={action + ' ' + row.label}
                              disabled={working !== null}
                              onClick={() => void act(row)}
                              className="col-start-2 justify-self-end sm:col-start-3"
                            >
                              {working === row.id ? 'Working…' : action}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </details>
              );
            })}
            {needle &&
              !storedItems.some((row) =>
                [
                  row.label,
                  row.description ?? '',
                  ...row.files,
                  ...(row.used_by ?? []),
                ]
                  .join(' ')
                  .toLocaleLowerCase()
                  .includes(needle),
              ) && (
                <p className="text-sm text-muted-foreground">
                  No files match this search.
                </p>
              )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
