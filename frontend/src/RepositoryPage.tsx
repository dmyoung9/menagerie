import {
  SetupWhy,
  SuggestAction,
  type SetupEvidence,
} from '@/components/setup-suggest';
import {
  chooseDownloadBundle,
  companionRepository,
  needsPrism,
} from '@/download-suggestion';
import { InfiniteFooter } from '@/components/infinite-footer';
import {
  FileEntriesTable,
  FileEntryRow,
  InventoryFilter,
  InventoryFilters,
  InventorySelectionBar,
} from '@/components/file-inventory-view';
import { useFileFitSnapshot } from '@/hooks/use-file-fit-snapshot';
import { TableCell, TableRow } from '@/components/ui/table';
import {
  RepositoryFitBadge,
  RepositoryFitLegend,
} from '@/components/repository-fit-badge';
import {
  repositoryProjectorDependencies,
  repositoryWeightFit,
} from '@/variant-fit';
import {
  buildRepositoryFileTree,
  flattenRepositoryFileTree,
} from '@/repository-file-tree';
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  Download,
  CircleCheck,
  ChevronRight,
  ChevronDown,
  File,
  Folder,
  FolderOpen,
  RefreshCw,
} from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { RepositoryHeader } from './RepositoryHeader';
import { VariantDialog } from './VariantDialog';
import './repository-file-tree.css';
import { decodeShare, sharedFileGroups } from './share-links';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { bytes } from '@/lib/formatters';
import { downloadActive, modelDownloads } from '@/lib/model-downloads';
import {
  STATUS_FILTER_LABELS,
  buildGroupRows,
  classifyFileName,
  filterGroupRows,
  retryGroups,
  sortGroupRows,
  summaryFor,
  type AcquisitionSummary,
  type GroupRow,
  type RepositoryFilters,
  type SortDir,
  type SortKey,
  type StatusFilter,
} from '@/repository-model';
import {
  job as downloadJob,
  repositoryManifest,
  repositoryReadme,
} from '@/contracts';
import { api, message, readApi, Tabs, waitForToken } from '@/ui';
import type {
  HostSettings,
  HostSnapshot,
  Job,
  RepositoryManifest,
  RepositoryReadme,
  Runtime,
} from '@/types';
import { go } from '@/navigation';

interface RepositoryPageProps {
  /** `org/model` path of the repository to show. */
  repo: string;
  /** Pinned revision (commit/tag) to open; empty = repository default. */
  revision?: string;
  /** Hash to return to via "Back"; defaults to the Models tab. */
  returnTo?: string;
  /** Running jobs, used to surface the in-flight acquisition for this repo. */
  jobs?: Job[];
  host?: HostSnapshot;
  settings?: Pick<
    HostSettings,
    'gpu_headroom_mib' | 'ram_headroom_mib' | 'sample_seconds'
  >;
  partialOffloadSupported?: boolean;
  runtimes?: readonly Runtime[];
  runtimesLoading?: boolean;
  companionPicker?: boolean;
  /** Optional: let the App refresh slices when a job finishes. */
  onJobFinished?: (repo: string) => void;
  onDownloadAccepted?: (job: Job) => void;
  initialSection?: 'About' | 'Files';
  installed?: { id: string; name: string }[];
}

function repositoryRepoPath(repo: string) {
  return 'models/repo/' + repo;
}

const MAX_TREE_INDENT = 5;

/** Connect sibling rows continuously, without moving the checkbox column. */
function FileTreeName({
  guides,
  open = false,
  children,
}: {
  guides: readonly boolean[];
  open?: boolean;
  children: ReactNode;
}) {
  const lanes = guides.slice(0, MAX_TREE_INDENT);
  const step = 'var(--repo-tree-indent)';
  const guideInset = (lane: number) =>
    `calc(var(--repo-tree-start) + 0.4375rem + ${lane} * ${step})`;

  return (
    <div
      className="repo-tree-name min-w-0"
      data-tree-root={lanes.length === 0 ? '' : undefined}
      style={{ marginInlineStart: `calc(${lanes.length} * ${step})` }}
    >
      <span aria-hidden="true" className="pointer-events-none absolute inset-0">
        {lanes.map((continues, lane) => {
          const current = lane === guides.length - 1;
          if (!current && !continues) return null;
          return (
            <span
              key={lane}
              data-tree-guide={
                current ? (continues ? 'tee' : 'elbow') : 'trunk'
              }
              className="absolute -top-px border-s border-muted-foreground/65"
              style={{
                insetInlineStart: guideInset(lane),
                bottom: continues ? '-1px' : 'auto',
                height: continues
                  ? undefined
                  : 'calc(var(--repo-tree-axis) + 1px)',
              }}
            >
              {current && (
                <span
                  data-tree-branch=""
                  className="absolute start-0 border-t border-muted-foreground/65"
                  style={{
                    top: 'calc(var(--repo-tree-axis) + 1px)',
                    width: `calc(${step} - 0.625rem)`,
                  }}
                />
              )}
            </span>
          );
        })}
        {open && guides.length < MAX_TREE_INDENT && (
          <span
            data-tree-guide="stem"
            className="absolute -bottom-px top-[calc(var(--repo-tree-axis)+0.625rem)] border-s border-muted-foreground/65"
            style={{ insetInlineStart: guideInset(lanes.length) }}
          />
        )}
      </span>
      {children}
    </div>
  );
}

function FileTreeIcon() {
  return (
    <File
      className="size-3.5 shrink-0 text-muted-foreground"
      aria-hidden="true"
    />
  );
}

const SafeMarkdownArticle = lazy(() =>
  import('@/components/safe-markdown').then(({ SafeMarkdownArticle }) => ({
    default: SafeMarkdownArticle,
  })),
);

export function RepositoryPage({
  repo,
  revision = '',
  returnTo,
  host,
  settings,
  partialOffloadSupported,
  runtimes = [],
  runtimesLoading = false,
  companionPicker = false,
  jobs = [],
  onJobFinished,
  onDownloadAccepted,
  initialSection = 'Files',
  installed = [],
}: RepositoryPageProps) {
  const [requestedRepo, setRequestedRepo] = useState<string | null>(null);
  const [requestedRevision, setRequestedRevision] = useState<string | null>(
    null,
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [selectionOwner, setSelectionOwner] = useState<'user' | 'suggestion'>();
  const [suggestedFile, setSuggestedFile] = useState<{
    scope: string;
    id: string;
    evidence: SetupEvidence;
    bundle: NonNullable<ReturnType<typeof chooseDownloadBundle>>;
  }>();
  const [revisionPrompt, setRevisionPrompt] = useState<string | null>(null);

  const [manifest, setManifest] = useState<RepositoryManifest | null>(null);
  const [manifestLoading, setManifestLoading] = useState(false);
  const [manifestError, setManifestError] = useState('');

  const [readme, setReadme] = useState<RepositoryReadme | null>(null);
  const [readmeLoading, setReadmeLoading] = useState(false);
  const [readmeError, setReadmeError] = useState('');

  const [filters, setFilters] = useState<RepositoryFilters>({
    search: '',
    type: 'all',
    quantization: 'all',
    status: 'all',
  });
  const [sortKey, setSortKey] = useState<SortKey>('file');
  const [sortDir, setSortDir] = useState<SortDir>('asc');
  const [expanded, setExpanded] = useState<string | null>(null);
  const [folderOverrides, setFolderOverrides] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const [section, setSection] = useState(initialSection);
  const [variantOpen, setVariantOpen] = useState(false);

  const manifestSeq = useRef(0);
  const readmeSeq = useRef(0);
  const processedJob = useRef<string | null>(null);

  const resolvedRevision = manifest?.revision ?? null;

  const loadReadme = useCallback((repoName: string, rev: string) => {
    const seq = ++readmeSeq.current;
    setReadmeLoading(true);
    setReadme(null);
    setReadmeError('');
    readApi<RepositoryReadme>(
      '/api/catalog/hf/readme?repo=' +
        encodeURIComponent(repoName) +
        '&revision=' +
        encodeURIComponent(rev || 'main'),
      repositoryReadme,
    )
      .then((value) => {
        if (seq === readmeSeq.current) {
          if (value.repo !== repoName || value.revision !== rev) {
            setReadmeError(
              'The model card did not match this repository revision.',
            );
          } else {
            setReadme(value);
          }
          setReadmeLoading(false);
        }
      })
      .catch((err) => {
        if (seq === readmeSeq.current) {
          setReadmeError(message(err));
          setReadmeLoading(false);
        }
      });
  }, []);

  // The manifest is a POST; block it until the dashboard token is established
  // so an initial-load POST never races the /api/status that carries it.
  const loadManifest = useCallback(
    async (repoName: string, rev: string) => {
      const seq = ++manifestSeq.current;
      setManifestLoading(true);
      setManifest(null);
      ++readmeSeq.current;
      setReadme(null);
      setReadmeLoading(true);
      setReadmeError('');
      setManifestError('');
      await waitForToken();
      readApi<RepositoryManifest>(
        '/api/downloads/manifest',
        repositoryManifest,
        {
          repo: repoName,
          revision: rev || 'main',
        },
      )
        .then((value) => {
          if (seq === manifestSeq.current) {
            setManifest(value);
            setManifestLoading(false);
            loadReadme(repoName, value.revision);
          }
        })
        .catch((err) => {
          if (seq === manifestSeq.current) {
            setManifestError(message(err));
            setReadmeLoading(false);
            setReadmeError('Could not identify the model card revision.');
            setManifestLoading(false);
          }
        });
    },
    [loadReadme],
  );

  const adopt = useCallback(
    (repoName: string, revName: string) => {
      setSelected([]);
      setSelectionOwner(undefined);
      setSuggestedFile(undefined);
      setExpanded(null);
      setFolderOverrides(new Map());
      setRequestedRepo(repoName);
      setRequestedRevision(revName);
      void loadManifest(repoName, revName);
    },
    [loadManifest],
  );

  function reload() {
    void loadManifest(repo, requestedRevision || 'main');
  }

  function acceptChangeRevision() {
    if (revisionPrompt === null) return;
    setRevisionPrompt(null);
    setSelected([]);
    setSelectionOwner(undefined);
    setSuggestedFile(undefined);
    setExpanded(null);
    setFolderOverrides(new Map());
    setRequestedRepo(repo);
    setRequestedRevision(revisionPrompt);
    void loadManifest(repo, revisionPrompt);
  }

  function keepRevision() {
    setRevisionPrompt(null);
    const current = requestedRevision || '';
    go(
      repositoryRepoPath(repo) +
        (current ? '?revision=' + encodeURIComponent(current) : ''),
    );
  }

  // Adopt a new repo/revision from the props, guarding an in-flight selection.
  useEffect(() => {
    if (revisionPrompt) return;
    if (
      requestedRepo !== null &&
      requestedRepo === repo &&
      requestedRevision === revision
    )
      return;
    // Same repo, incoming revision differs, user has a selection -> explicit
    // "Change revision?" prompt; never silently apply old bytes to new bytes.
    if (
      selected.length > 0 &&
      requestedRepo === repo &&
      requestedRevision !== revision
    ) {
      setRevisionPrompt(revision);
      return;
    }
    adopt(repo, revision);
  }, [
    revisionPrompt,
    requestedRepo,
    requestedRevision,
    repo,
    revision,
    selected,
    adopt,
  ]);

  const currentJob = useMemo(() => {
    const related = modelDownloads(jobs).filter(
      (job) => job.repo === repo && job.operation === 'download_files',
    );
    return related.find(downloadActive) ?? related[0];
  }, [jobs, repo]);

  // When the in-flight acquisition for this repo reaches a terminal state,
  // refresh the manifest to pick up the new local statuses.
  useEffect(() => {
    const job = currentJob;
    if (!job) {
      processedJob.current = null;
      return;
    }
    if (
      ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(job.state) &&
      processedJob.current !== job.id
    ) {
      processedJob.current = job.id;
      onJobFinished?.(repo);
      const rev = requestedRevision || 'main';
      void loadManifest(repo, rev);
    }
  }, [currentJob, repo, requestedRevision, onJobFinished, loadManifest]);

  const rows = useMemo(
    () => (manifest ? buildGroupRows(manifest) : []),
    [manifest],
  );
  const fitSnapshot = useFileFitSnapshot(
    section === 'Files' && resolvedRevision
      ? JSON.stringify([repo, revision, resolvedRevision])
      : null,
    host,
    settings?.gpu_headroom_mib,
    settings?.sample_seconds,
  );
  const estimates = useMemo(() => {
    const dependencies = repositoryProjectorDependencies(rows);
    const options = {
      gpuHeadroomMiB: settings?.gpu_headroom_mib,
      ramHeadroomMiB: settings?.ram_headroom_mib,
      sampleSeconds: settings?.sample_seconds,
      partialOffloadSupported,
      now: fitSnapshot?.checkedAt,
    };
    return new Map(
      rows.map((row) => [
        row.id,
        repositoryWeightFit(row, dependencies, fitSnapshot?.host, options),
      ]),
    );
  }, [
    rows,
    fitSnapshot,
    settings?.gpu_headroom_mib,
    settings?.ram_headroom_mib,
    settings?.sample_seconds,
    partialOffloadSupported,
  ]);
  const showFit = [...estimates.values()].some(
    ({ kind }) => kind !== 'not-applicable',
  );
  const filtered = useMemo(
    () => filterGroupRows(rows, filters),
    [rows, filters],
  );
  const sorted = useMemo(
    () => sortGroupRows(filtered, sortKey, sortDir),
    [filtered, sortKey, sortDir],
  );
  const filtersActive = anyActiveFilters(filters);
  const tree = useMemo(
    () =>
      buildRepositoryFileTree(
        sorted,
        (row) => row.name,
        (row) => row.id,
      ),
    [sorted],
  );
  const expandedPaths = useMemo(() => {
    return new Set(
      flattenRepositoryFileTree(tree, new Set(), { expandAll: true }).flatMap(
        ({ node }) =>
          node.kind === 'folder' &&
          (folderOverrides.get(node.path) ?? filtersActive)
            ? [node.path]
            : [],
      ),
    );
  }, [tree, folderOverrides, filtersActive]);
  const visibleNodes = useMemo(
    () => flattenRepositoryFileTree(tree, expandedPaths),
    [tree, expandedPaths],
  );
  const [filePage, setFilePage] = useState({ scope: '', count: 60 });
  const fileScope = JSON.stringify([repo, revision, filters, sortKey, sortDir]);
  const fileLimit = filePage.scope === fileScope ? filePage.count : 60;
  const visibleTreeDepth = Math.min(
    MAX_TREE_INDENT,
    visibleNodes.reduce(
      (deepest, { node, depth }) =>
        Math.max(
          deepest,
          depth +
            (node.kind === 'file' &&
            isBundle(node.row) &&
            expanded === node.row.id
              ? 1
              : 0),
        ),
      0,
    ),
  );
  const visibleIds = useMemo(
    () =>
      visibleNodes.flatMap(({ node }) =>
        node.kind === 'file' ? [node.row.id] : [],
      ),
    [visibleNodes],
  );
  const allSelected =
    visibleIds.length > 0 && visibleIds.every((id) => selected.includes(id));
  const partial =
    !allSelected && visibleIds.some((id) => selected.includes(id));
  const hiddenSelected =
    selected.length - visibleIds.filter((id) => selected.includes(id)).length;

  const resumeShare = returnTo?.startsWith('share?deployment=')
    ? decodeShare(returnTo.slice('share?deployment='.length))
    : undefined;
  const matchedShareFiles =
    resumeShare && manifest && sharedFileGroups(resumeShare.model, manifest);

  const summary: AcquisitionSummary | undefined =
    manifest && selected.length > 0
      ? summaryFor(manifest, selected)
      : undefined;
  const retryIds = manifest ? retryGroups(manifest, selected) : [];

  function isBundle(row: GroupRow) {
    return row.kind === 'gguf_split' || row.kind === 'safetensors';
  }

  const [imageScope, setImageScope] = useState('');
  const images = imageScope === JSON.stringify([repo, resolvedRevision]);
  const suggestionScope = JSON.stringify([repo, resolvedRevision, images]);
  const fileSuggestion =
    suggestedFile?.scope === suggestionScope ? suggestedFile : undefined;
  function markSelectionEdited() {
    setSelectionOwner('user');
    setSuggestedFile(undefined);
  }
  function toggleSelected(id: string) {
    markSelectionEdited();
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  function setHeaderSelection() {
    markSelectionEdited();
    setSelected(
      allSelected
        ? selected.filter((id) => !visibleIds.includes(id))
        : [...new Set([...selected, ...visibleIds])],
    );
  }

  function clearSelection() {
    markSelectionEdited();
    setSelected([]);
  }

  function downloadSelected(ids = selected) {
    if (
      !manifest ||
      manifest.gated ||
      !resolvedRevision ||
      !ids.length ||
      summaryFor(manifest, ids).toDownload === 0
    )
      return;
    readApi('/api/downloads/files', downloadJob, {
      repo,
      revision: resolvedRevision,
      selected: ids,
      ...(!requestedRevision || requestedRevision === 'main'
        ? { upstream_ref: 'main' }
        : {}),
    })
      .then((job) => {
        onDownloadAccepted?.(job);
        onJobFinished?.(repo);
      })
      .catch((err) => {
        setManifestError(message(err));
      });
  }

  function retryFailed() {
    if (
      !manifest ||
      manifest.gated ||
      !resolvedRevision ||
      retryIds.length === 0
    )
      return;
    readApi('/api/downloads/files', downloadJob, {
      repo,
      revision: resolvedRevision,
      selected: retryIds,
      ...(!requestedRevision || requestedRevision === 'main'
        ? { upstream_ref: 'main' }
        : {}),
    })
      .then((job) => {
        onDownloadAccepted?.(job);
        onJobFinished?.(repo);
      })
      .catch((err) => {
        setManifestError(message(err));
      });
  }

  function downloaded(exact: boolean, available = false) {
    if (!exact && !available) return null;
    const label = exact ? 'Downloaded' : 'Available locally';
    return (
      <span className="inline-flex" title={label}>
        <CircleCheck className="size-4 text-emerald-400" aria-hidden="true" />
        <span className="sr-only">{label}</span>
      </span>
    );
  }

  /** Click a column header: re-sort by that column, or flip direction on repeat. */
  function toggleSort(key: SortKey, desc?: boolean) {
    if (desc !== undefined) {
      setSortKey(key);
      setSortDir(desc ? 'desc' : 'asc');
    } else if (key === sortKey) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'size' ? 'desc' : 'asc');
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <RepositoryHeader
        key={repo}
        repo={repo}
        revision={resolvedRevision ?? revision}
        manifest={manifest?.repo === repo ? manifest : null}
        returnTo={returnTo || 'models'}
      />
      {resumeShare && (
        <Alert>
          <AlertTitle>Files for the shared deployment</AlertTitle>
          <AlertDescription>
            {matchedShareFiles
              ? 'The pinned manifest identifies the matching weights and any shared projector. Review the selection before downloading.'
              : 'Select the shared variant manually if the manifest can’t verify it. Return to the deployment review after installing the files.'}
            <div className="mt-2 flex flex-wrap gap-2">
              {matchedShareFiles && (
                <Button
                  variant="outline"
                  onClick={() => {
                    markSelectionEdited();
                    setSelected(matchedShareFiles);
                    setSection('Files');
                  }}
                >
                  Select shared files
                </Button>
              )}
              <Button variant="outline" onClick={() => go(returnTo!)}>
                Back to deployment review
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}
      <Tabs
        label="Model detail sections"
        items={['About', 'Files']}
        value={section}
        onChange={(next) => setSection(next === 'About' ? 'About' : 'Files')}
      />
      {installed.length > 0 && (
        <Card className="mb-2">
          <CardHeader>
            <CardTitle>Installed variants</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {installed.map((model) => (
              <a
                key={model.id}
                className={buttonVariants({
                  variant: 'outline',
                  className:
                    'h-auto whitespace-normal text-left break-all py-1',
                })}
                href={'#/models/installed/' + model.id}
              >
                {model.name}
              </a>
            ))}
          </CardContent>
        </Card>
      )}
      {variantOpen && host && manifest && !manifest.gated && (
        <VariantDialog
          source="hf"
          name={repo}
          host={host}
          settings={settings}
          pinnedRevision={resolvedRevision || revision || undefined}
          api={api}
          close={() => setVariantOpen(false)}
          queued={() => onJobFinished?.(repo)}
          openModel={(name) => go(repositoryRepoPath(name))}
        />
      )}
      {section === 'Files' && (
        <>
          {manifestError && (
            <Alert variant="destructive">
              <AlertTitle>Could not load the repository files.</AlertTitle>
              <AlertDescription>{manifestError}</AlertDescription>
              <Button variant="outline" size="sm" onClick={reload}>
                Try again
              </Button>
            </Alert>
          )}

          <Card className="overflow-clip">
            <CardHeader className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <CardTitle>Repository files</CardTitle>
                <p className="mt-1 text-xs text-muted-foreground">
                  Browse the published files and choose what to download.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                {host && manifest && !manifest.gated && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setVariantOpen(true)}
                  >
                    Choose variant
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => go('models/downloads')}
                >
                  View downloads
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {!companionPicker &&
                rows.some((row) => row.type === 'Projector candidate') && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={images}
                      onChange={(event) => {
                        setImageScope(
                          event.target.checked
                            ? JSON.stringify([repo, resolvedRevision])
                            : '',
                        );
                        setSuggestedFile(undefined);
                      }}
                    />
                    Include a matching projector for image input in suggestions
                  </label>
                )}
              <SuggestAction
                requestScope={suggestionScope}
                source={
                  companionPicker
                    ? undefined
                    : { repo, revision: resolvedRevision }
                }
                disabled={Boolean(
                  manifest?.gated ||
                  manifestLoading ||
                  readmeLoading ||
                  runtimesLoading ||
                  resumeShare,
                )}
                showProfiles={false}
                onHints={(result) => {
                  const match =
                    manifest &&
                    chooseDownloadBundle({
                      manifest,
                      images,
                      rows,
                      runtimes,
                      host,
                      settings,
                      card: readme?.content,
                      packings: result.packings,
                      quant: result.hints.find(({ key }) => key === 'quant'),
                    });
                  if (!match) {
                    setSuggestedFile(undefined);
                    const companion = manifest && companionRepository(manifest);
                    if (companion) return companion;
                    if (
                      rows.some(
                        (row) =>
                          row.type === 'Model weights' &&
                          row.files.some((file) => needsPrism(file.name)),
                      ) &&
                      !runtimes.some(
                        (runtime) => runtime.managed?.source === 'prism',
                      )
                    )
                      return 'No complete bundle verified. PTQ1_0 and PQ2_0 require the PrismML llama.cpp fork. Check Engines or review the publisher’s stock build requirements.';
                    if (!runtimes.length)
                      return 'No engines available to check. Install a compatible engine under Engines, then try Suggest again.';
                    if (images)
                      return 'No complete bundle with a verified image projector fits the current engine and memory checks. Review projectors manually or suggest without image input.';
                    return 'No complete compatible download could be verified for the installed engines and current memory budget. You can still choose files manually.';
                  }
                  const protect =
                    selectionOwner === 'user' ||
                    (selected.length > 0 && selectionOwner !== 'suggestion');
                  setSuggestedFile({
                    scope: suggestionScope,
                    id: match.row.id,
                    bundle: match,
                    evidence: {
                      label: 'Quantization',
                      suggestion: match.label,
                      hint: match.evidence,
                      reason: match.reason,
                      ...(protect
                        ? {
                            kept: selected.length
                              ? `${selected.length} selected group(s)`
                              : 'No files selected',
                          }
                        : {}),
                    },
                  });
                  if (protect) {
                    return match.groups.every((id) => selected.includes(id))
                      ? 'Your selection already includes the suggested bundle.'
                      : 'Your file selection was kept. Review the suggested bundle separately.';
                  }
                  setSelectionOwner('suggestion');
                  setSelected(match.groups);
                  return `${match.label} bundle selected. Nothing has been downloaded.${!readme?.content ? ' The model card was unavailable; placement uses the pinned manifest and host budget.' : ''}`;
                }}
              />
              {fileSuggestion && (
                <section
                  aria-label="Suggested download bundle"
                  className="space-y-2 rounded-md border p-3 text-sm"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-medium">Suggested download bundle</p>
                    {!visibleNodes
                      .slice(0, fileLimit)
                      .some(
                        ({ node }) =>
                          node.kind === 'file' &&
                          node.row.id === fileSuggestion.id,
                      ) && (
                      <SetupWhy
                        item={fileSuggestion.evidence}
                        applied={fileSuggestion.bundle.groups.every((id) =>
                          selected.includes(id),
                        )}
                      />
                    )}
                  </div>
                  <p className="break-words">
                    {fileSuggestion.bundle.row.name}
                    {fileSuggestion.bundle.row.count > 1 &&
                      ` · all ${fileSuggestion.bundle.row.count} required files`}
                  </p>
                  <p className="text-muted-foreground">
                    {fileSuggestion.bundle.reason}
                  </p>
                  {fileSuggestion.bundle.includes.map(
                    ({ row, reason, quote }) => (
                      <details key={row.id}>
                        <summary className="cursor-pointer break-words">
                          {row.type === 'Projector candidate'
                            ? 'Projector'
                            : 'Drafting head'}
                          : {row.name}
                        </summary>
                        <p className="text-muted-foreground">{reason}</p>
                        {quote && (
                          <blockquote className="break-words border-s-2 ps-3 text-muted-foreground">
                            {quote}
                          </blockquote>
                        )}
                      </details>
                    ),
                  )}
                  {fileSuggestion.bundle.integratedMtp && (
                    <p className="text-muted-foreground">
                      MTP is included in the weights. No separate head was
                      selected.
                    </p>
                  )}
                  {fileSuggestion.bundle.excludes
                    .filter((item) => item.recommended)
                    .map(({ row, reason }) => (
                      <p key={row.id} className="break-words">
                        Optional: {row.name} · {reason}
                      </p>
                    ))}
                  {fileSuggestion.bundle.excludes.length > 0 && (
                    <details>
                      <summary className="cursor-pointer">
                        Optional or unverified files not added (
                        {fileSuggestion.bundle.excludes.length})
                      </summary>
                      <ul className="mt-2 space-y-1 text-muted-foreground">
                        {fileSuggestion.bundle.excludes.map(
                          ({ row, reason, recommended }) => (
                            <li className="break-words" key={row.id}>
                              {recommended && (
                                <strong>Recommended optional · </strong>
                              )}
                              {row.name}: {reason}
                            </li>
                          ),
                        )}
                      </ul>
                    </details>
                  )}
                  {fileSuggestion.evidence.kept !== undefined &&
                    !fileSuggestion.bundle.groups.every((id) =>
                      selected.includes(id),
                    ) && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setSelected(fileSuggestion.bundle.groups);
                          setSelectionOwner('user');
                          setSuggestedFile(undefined);
                        }}
                      >
                        Replace selection with this bundle
                      </Button>
                    )}
                </section>
              )}
              <InventoryFilters
                search={filters.search}
                searchLabel="Filter repository files"
                setSearch={(search) => {
                  setFolderOverrides(new Map());
                  setFilters({ ...filters, search });
                }}
                active={filtersActive}
                onClear={() => {
                  setFilters({
                    search: '',
                    type: 'all',
                    quantization: 'all',
                    status: 'all',
                  });
                  setFolderOverrides(new Map());
                }}
              >
                <InventoryFilter
                  customPicker
                  label="File type"
                  value={filters.type}
                  options={typeOptions().map((o) => [
                    o,
                    o === 'all' ? 'All types' : o,
                  ])}
                  onChange={(v) =>
                    setFilters({
                      ...filters,
                      type: v as RepositoryFilters['type'],
                    })
                  }
                />
                <InventoryFilter
                  customPicker
                  label="Quantization"
                  value={filters.quantization}
                  options={quantOptions(rows).map((o) => [
                    o,
                    o === 'all' ? 'All quants' : o,
                  ])}
                  onChange={(v) => setFilters({ ...filters, quantization: v })}
                />
                <InventoryFilter
                  customPicker
                  label="Local status"
                  value={filters.status}
                  options={statusFilterOptions().map((o) => [
                    o,
                    STATUS_FILTER_LABELS[
                      o as keyof typeof STATUS_FILTER_LABELS
                    ] ?? o,
                  ])}
                  onChange={(v) =>
                    setFilters({ ...filters, status: v as StatusFilter })
                  }
                />
              </InventoryFilters>
              {showFit && <RepositoryFitLegend />}
              <FileEntriesTable
                customPicker
                label="Repository files"
                containerProps={{
                  className: 'repo-file-tree',
                  style: {
                    '--repo-visible-depth': visibleTreeDepth,
                  } as CSSProperties,
                }}
                columns={[
                  ['file', 'File'],
                  ['type', 'Type'],
                  ['quantization', 'Quantization'],
                  ['size', 'Size'],
                  ['status', 'Downloaded'],
                ]}
                sort={{ key: sortKey, desc: sortDir === 'desc' }}
                onSort={toggleSort}
                selection={{
                  checked: allSelected,
                  partial,
                  disabled: !visibleIds.length,
                  onChange: setHeaderSelection,
                }}
              >
                {manifestLoading && (
                  <TableRow>
                    <TableCell colSpan={7}>
                      <Skeleton className="h-4 w-full rounded" />
                    </TableCell>
                  </TableRow>
                )}
                {visibleNodes.slice(0, fileLimit).map(({ node, guides }) => {
                  if (node.kind === 'folder') {
                    const open = expandedPaths.has(node.path);
                    return (
                      <TableRow
                        role="row"
                        key={node.key}
                        className="bg-muted/35"
                      >
                        <TableCell
                          role="cell"
                          data-table-stack="select"
                          className="px-0"
                        />
                        <TableCell
                          role="cell"
                          data-table-stack="group"
                          colSpan={6}
                          className="relative"
                        >
                          <FileTreeName guides={guides} open={open}>
                            <button
                              type="button"
                              className="repo-tree-label w-fit max-w-full rounded-sm text-left font-semibold text-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                              title={node.path}
                              aria-label={
                                (open ? 'Collapse ' : 'Expand ') + node.path
                              }
                              aria-expanded={open}
                              onClick={() =>
                                setFolderOverrides((prev) =>
                                  new Map(prev).set(node.path, !open),
                                )
                              }
                            >
                              {open ? (
                                <ChevronDown
                                  className="size-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              ) : (
                                <ChevronRight
                                  className="size-3.5 shrink-0"
                                  aria-hidden="true"
                                />
                              )}
                              {open ? (
                                <FolderOpen
                                  className="size-4 shrink-0 fill-primary/20 text-primary"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Folder
                                  className="size-4 shrink-0 fill-primary/20 text-primary"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="break-all">{node.name}</span>
                            </button>
                          </FileTreeName>
                        </TableCell>
                      </TableRow>
                    );
                  }
                  const row = node.row;
                  const isRowBundle = isBundle(row);
                  const isExpanded = expanded === row.id;
                  return (
                    <Fragment key={node.key}>
                      <FileEntryRow
                        suggested={
                          fileSuggestion?.bundle.groups.includes(row.id) &&
                          selected.includes(row.id)
                        }
                        selection={{
                          label: isRowBundle
                            ? `Select ${row.name} and all required files`
                            : `Select ${row.name}`,
                          checked: selected.includes(row.id),
                          onChange: () => toggleSelected(row.id),
                        }}
                        name={
                          <FileTreeName
                            guides={guides}
                            open={isRowBundle && isExpanded}
                          >
                            {isRowBundle ? (
                              <button
                                type="button"
                                className="repo-tree-label max-w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                onClick={() =>
                                  setExpanded((prev) =>
                                    prev === row.id ? null : row.id,
                                  )
                                }
                                aria-expanded={isExpanded}
                                aria-label={
                                  (isExpanded
                                    ? 'Hide files in '
                                    : 'Show files in ') + row.name
                                }
                              >
                                {isExpanded ? (
                                  <ChevronDown
                                    className="size-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ChevronRight
                                    className="size-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                )}
                                <FileTreeIcon />
                                <span className="min-w-0 [overflow-wrap:anywhere]">
                                  <strong>{node.name}</strong>{' '}
                                  <span className="whitespace-nowrap text-muted-foreground">
                                    · {row.count} files
                                  </span>
                                </span>
                              </button>
                            ) : (
                              <span className="repo-tree-label">
                                <span
                                  className="repo-tree-decoration"
                                  aria-hidden="true"
                                >
                                  <span className="w-3.5" />
                                  <FileTreeIcon />
                                </span>
                                <strong
                                  className="min-w-0 [overflow-wrap:anywhere]"
                                  title={node.path}
                                >
                                  {node.name}
                                </strong>
                              </span>
                            )}
                            {isRowBundle && !row.complete && (
                              <p className="text-xs text-destructive">
                                Incomplete model bundle
                              </p>
                            )}
                          </FileTreeName>
                        }
                        role={row.type}
                        quant={
                          <div
                            className={
                              fileSuggestion?.id === row.id
                                ? 'grid justify-items-start gap-1'
                                : undefined
                            }
                          >
                            <RepositoryFitBadge
                              quant={row.quantization}
                              estimate={estimates.get(row.id)?.kind}
                              reason={estimates.get(row.id)?.reason}
                              showUnavailable={
                                estimates.get(row.id)?.kind === 'unknown'
                              }
                            />
                            {fileSuggestion?.id === row.id && (
                              <SetupWhy
                                item={fileSuggestion.evidence}
                                applied={fileSuggestion.bundle.groups.every(
                                  (id) => selected.includes(id),
                                )}
                              />
                            )}
                          </div>
                        }
                        quantUnavailable={
                          row.quantization === 'Unknown' &&
                          estimates.get(row.id)?.kind === 'not-applicable'
                        }
                        size={row.size === null ? '—' : bytes(row.size)}
                        downloaded={downloaded(
                          row.count > 0 && row.downloaded_count === row.count,
                          row.available_locally,
                        )}
                      />
                      {isRowBundle &&
                        isExpanded &&
                        row.files.map((f, index) => (
                          <FileEntryRow
                            key={f.name}
                            secondary
                            name={
                              <FileTreeName
                                guides={[
                                  ...guides,
                                  index < row.files.length - 1,
                                ]}
                              >
                                <span className="repo-tree-label">
                                  <span
                                    className="repo-tree-decoration"
                                    aria-hidden="true"
                                  >
                                    <span className="w-3.5" />
                                    <FileTreeIcon />
                                  </span>
                                  <span
                                    className="min-w-0 [overflow-wrap:anywhere]"
                                    title={f.name}
                                  >
                                    {f.name}
                                  </span>
                                </span>
                              </FileTreeName>
                            }
                            role={classifyFileName(f.name)}
                            quant={
                              row.quantization === 'Unknown'
                                ? '—'
                                : row.quantization
                            }
                            size={f.size === null ? '—' : bytes(f.size)}
                            downloaded={downloaded(
                              f.status === 'downloaded',
                              f.available_locally,
                            )}
                          />
                        ))}
                    </Fragment>
                  );
                })}
                {!manifestLoading && sorted.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7}>
                      {rows.length
                        ? 'No files match these filters.'
                        : 'No repository files to show.'}
                    </TableCell>
                  </TableRow>
                )}
              </FileEntriesTable>
              <InfiniteFooter
                more={visibleNodes.length > fileLimit}
                progress={fileLimit}
                load={() =>
                  setFilePage({ scope: fileScope, count: fileLimit + 60 })
                }
                label="more files"
              />
              <p className="text-xs text-muted-foreground">
                {sorted.length} of {rows.length} rows
              </p>
              <InventorySelectionBar
                sticky={summary ? 'bottom' : false}
                clearDisabled={!summary}
                summary={
                  summary ? (
                    <>
                      {summary.count} files selected ·{' '}
                      {summary.allDownloaded
                        ? 'already downloaded'
                        : summary.size === null
                          ? 'download size partly unknown'
                          : bytes(summary.size) + ' to download'}
                      {hiddenSelected > 0 &&
                        ' · ' + hiddenSelected + ' outside current view'}
                    </>
                  ) : (
                    'No files selected'
                  )
                }
                onClear={clearSelection}
              >
                {retryIds.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={Boolean(manifest?.gated)}
                    onClick={retryFailed}
                  >
                    <RefreshCw />
                    Retry failed files
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={
                    Boolean(manifest?.gated) ||
                    !summary?.toDownload ||
                    summary.allDownloaded
                  }
                  onClick={() => downloadSelected()}
                >
                  <Download />
                  Download selected
                </Button>
              </InventorySelectionBar>
            </CardContent>
          </Card>
        </>
      )}
      {section === 'About' && (
        <Card className="max-w-4xl">
          <CardHeader>
            <CardTitle>Model card</CardTitle>
          </CardHeader>
          <CardContent className="min-w-0">
            {readmeLoading ? (
              <p className="p-4 text-sm text-muted-foreground">
                Loading model card…
              </p>
            ) : readme?.content?.trim() ? (
              <Suspense
                fallback={
                  <p className="p-4 text-sm text-muted-foreground">
                    Loading model card…
                  </p>
                }
              >
                <SafeMarkdownArticle
                  markdown={readme.content}
                  repo={repo}
                  revision={resolvedRevision ?? (revision || 'main')}
                />
              </Suspense>
            ) : readmeError ? (
              <Alert variant="destructive" className="p-3">
                <AlertTitle>Could not load the model card.</AlertTitle>
                <AlertDescription>
                  {readmeError} You can still browse repository files.
                </AlertDescription>
              </Alert>
            ) : (
              <p className="p-4 text-sm text-muted-foreground">
                No model card is available for this revision.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {revisionPrompt !== null && (
        <AlertDialog
          open={true}
          onOpenChange={(open) => {
            if (!open) keepRevision();
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Change revision?</AlertDialogTitle>
              <AlertDialogDescription>
                Your file selection belongs to{' '}
                {requestedRevision || 'the current revision'}. Changing revision
                clears the selection; downloaded files are kept.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel onClick={keepRevision}>
                Keep revision
              </AlertDialogCancel>
              <AlertDialogAction onClick={acceptChangeRevision}>
                Change revision
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

function anyActiveFilters(f: RepositoryFilters): boolean {
  return (
    f.search.trim() !== '' ||
    f.type !== 'all' ||
    f.quantization !== 'all' ||
    f.status !== 'all'
  );
}

const TYPE_ORDER = [
  'all',
  'Model weights',
  'Projector candidate',
  'Drafting head candidate',
  'Draft model',
  'Chat template',
  'Configuration',
  'Tokenizer',
  'Documentation',
  'Other',
];

function typeOptions(): string[] {
  return [...TYPE_ORDER];
}

function quantOptions(rows: GroupRow[]): string[] {
  const set = new Set<string>(['all']);
  for (const r of rows) set.add(r.quantization);
  return [...set].sort();
}

function statusFilterOptions(): string[] {
  const opts: string[] = [];
  for (const k of Object.keys(
    STATUS_FILTER_LABELS,
  ) as (keyof typeof STATUS_FILTER_LABELS)[]) {
    if (k !== 'all') opts.push(k);
  }
  return ['all', ...opts];
}
