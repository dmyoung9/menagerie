import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  AudioLines,
  ChevronRight,
  FileBox,
  Image as ImageIcon,
  Minus,
  Video,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import type { CompanionOption } from '@/companion-options';
import { Dialog, Field, message, readApi } from '@/ui';
import { RepositoryPage } from '@/RepositoryPage';
import { job } from '@/contracts';
import * as d from '@/decode';
import type { Artifact, Job } from '@/types';

const filesDecoder = d.array(
  d.object({
    id: d.string,
    name: d.string,
    repo: d.string,
    source_revision: d.string,
    status: d.string,
    local_path: d.optional(d.nullable(d.string)),
    role: d.optional(d.nullable(d.string)),
    modalities: d.optional(d.array(d.string)),
    registered_artifact_id: d.optional(d.nullable(d.string)),
  }),
);

type CompanionRole = 'projector' | 'draft-head';
type DownloadedFile = ReturnType<typeof filesDecoder>[number];

function filenameHint(name: string): CompanionRole | undefined {
  const clean = name.toLowerCase();
  if (!clean.endsWith('.gguf')) return undefined;
  if (
    /(?:^|[/._-])(?:mmproj|(?:(?:mm|vision|audio|multimodal)[-_]?)?projector)(?:[/._-]|$)/.test(
      clean,
    )
  )
    return 'projector';
  if (/(?:^|\/)mtp(?:[/._-]|$)|(?:^|[._-])mtp[-_.]only(?:[._-]|$)/.test(clean))
    return 'draft-head';
  return undefined;
}
export function CompanionFiles({
  model,
  role,
  selected,
  label = 'Choose another file',
  selection,
}: {
  model?: Artifact;
  role: CompanionRole;
  selected: (path: string) => void;
  label?: string;
  selection?: {
    path: string;
    linked: CompanionOption[];
    allowPath?: boolean;
    modality?: 'Images' | 'Audio' | 'Video';
  };
}) {
  const [screen, setScreen] = useState<'files' | 'download' | null>(null);
  const [files, setFiles] = useState<ReturnType<typeof filesDecoder>>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [showUnverified, setShowUnverified] = useState(false);
  const [manualPath, setManualPath] = useState('');
  useEffect(() => {
    if (!screen) return;
    let alive = true;
    const refresh = () =>
      void Promise.all([
        readApi('/api/registry/downloaded_files', filesDecoder),
        readApi('/api/registry/jobs', d.array(job)),
      ])
        .then(([nextFiles, nextJobs]) => {
          if (alive) {
            setFiles(nextFiles);
            setJobs(nextJobs);
            setError('');
            setLoaded(true);
          }
        })
        .catch((e: unknown) => {
          if (alive) setError(message(e));
        });
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [screen]);
  const labelForRole = role === 'projector' ? 'projector' : 'draft head';
  const pinned = (file: DownloadedFile) =>
    Boolean(model?.source_revision) &&
    model?.repo?.toLowerCase() === file.repo.toLowerCase() &&
    model?.source_revision === file.source_revision;
  const declared =
    role === 'projector'
      ? model?.metadata?.projector
      : model?.metadata?.draft_head;
  const modelStem = (name: string) =>
    (name.split('/').pop() ?? name)
      .toLowerCase()
      .replace(/\.(gguf|mmproj)$/, '')
      .replace(/-\d{5}-of-\d{5}$/, '')
      .replace(/[-_.]mtp$/, '')
      .replace(
        /(?:[-_.](?:ud|qad))?[-_.](?:i?q\d+(?:[_-](?:k|\d|nl))?|pq\d+_[01]|p?tq\d+_[01]|mxfp4|nvfp4|bf16|f16|f32)(?:[_-](?:xxs|xs|xl|s|m|l))?$/,
        '',
      )
      .replace(
        /(?:^|[-_.])(?:mmproj|mtp|(?:vision[-_.]?)?projector)(?=[-_.]|$)/g,
        '',
      )
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  const stems = new Set(
    [model?.name ?? '', ...(model?.weight_files ?? [])]
      .map(modelStem)
      .filter(Boolean),
  );
  const acceptsProjector = (modes?: string[]) => {
    if (!selection?.modality || !modes?.length) return true;
    const allowed =
      selection.modality === 'Audio'
        ? ['audio']
        : selection.modality === 'Video'
          ? ['image', 'video']
          : ['image'];
    return modes.some((mode) => allowed.includes(mode.replace(/^input_/, '')));
  };
  const usable = files.filter(
    (file) =>
      file.status === 'downloaded' &&
      acceptsProjector(file.modalities) &&
      file.local_path &&
      (declared?.path === file.local_path || pinned(file)) &&
      (!file.role || file.role === role) &&
      (file.role || !file.registered_artifact_id) &&
      (file.role ||
        !filenameHint(file.name) ||
        filenameHint(file.name) === role),
  );
  const matches = usable.filter(
    (file) =>
      declared?.path === file.local_path ||
      ((file.role === role || filenameHint(file.name) === role) &&
        stems.has(modelStem(file.name))),
  );
  const linked = (selection?.linked ?? []).filter((option) =>
    acceptsProjector(option.modalities),
  );
  const associated = linked.filter(
    (option) => !matches.some((item) => item.local_path === option.path),
  );
  const unverified = usable.filter(
    (file) =>
      !matches.includes(file) &&
      !linked.some((option) => option.path === file.local_path),
  );
  const apply = (path: string) => {
    selected(path);
    setScreen(null);
  };
  const currentLabel =
    selection?.path &&
    (linked.find((option) => option.path === selection.path)?.name ??
      files.find((option) => option.local_path === selection.path)?.name ??
      selection.path.split(/[/\\]/).pop() ??
      'Projector selected');
  const openFiles = () => {
    setShowUnverified(false);
    setManualPath(selection?.path ?? '');
    setScreen('files');
  };
  const fileRow = (name: string, detail: string, path: string) => (
    <Button
      type="button"
      variant="outline"
      aria-pressed={selection ? selection.path === path : undefined}
      className="h-auto min-w-0 w-full justify-start gap-3 whitespace-normal px-3 py-2.5 text-left [overflow-wrap:anywhere]"
      onClick={() => apply(path)}
    >
      <FileBox
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground"
      />
      <span className="min-w-0 flex-1">
        <span className="block font-medium">{name}</span>
        <span className="block text-xs text-muted-foreground">{detail}</span>
      </span>
      <ChevronRight
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground"
      />
    </Button>
  );
  const renderFiles = (rows: DownloadedFile[], uncertain = false) => (
    <ul className="min-w-0 space-y-2">
      {!uncertain &&
        associated.map((option) => (
          <li key={option.path} className="min-w-0">
            {fileRow(option.name, 'Linked to this model', option.path)}
          </li>
        ))}
      {rows.map((file) => (
        <li key={file.id} className="min-w-0">
          {fileRow(
            file.name,
            uncertain
              ? 'Pairing not verified'
              : declared?.path === file.local_path
                ? 'Linked to this model'
                : !file.role
                  ? 'Filename match · file type unverified'
                  : 'Matching model name',
            file.local_path!,
          )}
        </li>
      ))}
    </ul>
  );
  const modality = selection?.modality || 'Images';
  const ModalityIcon =
    modality === 'Audio'
      ? AudioLines
      : modality === 'Video'
        ? Video
        : ImageIcon;
  return (
    <>
      {selection ? (
        <button
          type="button"
          aria-haspopup="dialog"
          className="flex min-w-0 items-start gap-2 bg-card p-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={openFiles}
        >
          <ModalityIcon
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-muted-foreground"
          />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">{modality}</span>
            <span
              className={
                currentLabel
                  ? 'block text-xs text-emerald-600 dark:text-emerald-400'
                  : 'block text-xs text-amber-700 dark:text-amber-300'
              }
            >
              {currentLabel ? 'Projector attached' : 'Needs projector'}
            </span>
            {currentLabel && (
              <span
                className="block truncate text-xs text-muted-foreground"
                title={currentLabel}
              >
                {currentLabel}
              </span>
            )}
          </span>
          <ChevronRight
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          />
        </button>
      ) : (
        <Button type="button" variant="outline" onClick={openFiles}>
          {label}
        </Button>
      )}
      {!selection && model?.repo && (
        <Button
          type="button"
          variant="outline"
          onClick={() => setScreen('download')}
        >
          Download companion files
        </Button>
      )}
      {screen && (
        <Dialog
          title={
            screen === 'files'
              ? selection
                ? modality === 'Audio'
                  ? 'Audio input'
                  : modality === 'Video'
                    ? 'Video input'
                    : 'Image input'
                : `Choose downloaded ${labelForRole}`
              : 'Download companion files'
          }
          wide={screen === 'download'}
          guardChanges={false}
          close={() => setScreen(null)}
        >
          {screen === 'download' && model?.repo ? (
            <>
              <RepositoryPage
                companionPicker
                repo={model.repo}
                revision={model.source_revision || ''}
                jobs={jobs}
              />
              <Button type="button" onClick={() => setScreen('files')}>
                Choose downloaded file
              </Button>
            </>
          ) : (
            <div className="grid min-w-0 gap-3">
              {error && <p role="alert">{error}</p>}
              {modality === 'Video' && (
                <p className="text-sm text-muted-foreground">
                  Choose the projector made for this model. Images and video
                  share this file.
                </p>
              )}
              {!loaded && !error && (
                <p role="status">Looking for downloaded files…</p>
              )}
              {matches.length + associated.length > 0
                ? renderFiles(matches)
                : loaded &&
                  !error && (
                    <p className="text-sm text-muted-foreground">
                      No downloaded {labelForRole} found for this model.
                    </p>
                  )}
              {unverified.length > 0 && (
                <div className="grid gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    className="w-fit"
                    aria-expanded={showUnverified}
                    onClick={() => setShowUnverified(!showUnverified)}
                  >
                    {showUnverified ? 'Hide' : 'Show'} unverified files
                  </Button>
                  {showUnverified && renderFiles(unverified, true)}
                </div>
              )}
              {selection && (
                <div className="grid gap-2">
                  {selection.path && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="w-fit"
                      onClick={() => apply('')}
                    >
                      <Minus aria-hidden="true" className="size-4" /> Remove
                      projector
                    </Button>
                  )}
                  {model?.repo && (
                    <Button
                      type="button"
                      variant="outline"
                      className="w-fit"
                      onClick={() => setScreen('download')}
                    >
                      Download companion files
                    </Button>
                  )}
                  {selection.allowPath && (
                    <details>
                      <summary>Use a projector file on this computer</summary>
                      <div className="grid gap-2 pt-2">
                        <Field label="Projector file path">
                          <Input
                            value={manualPath}
                            placeholder="/path/to/mmproj.gguf"
                            onChange={(event) =>
                              setManualPath(event.target.value)
                            }
                          />
                        </Field>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={!manualPath.trim()}
                          onClick={() => apply(manualPath.trim())}
                        >
                          Use this file
                        </Button>
                      </div>
                    </details>
                  )}
                </div>
              )}
            </div>
          )}
        </Dialog>
      )}
    </>
  );
}
