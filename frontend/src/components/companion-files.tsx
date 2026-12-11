import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, message, readApi } from '@/ui';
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
    registered_artifact_id: d.optional(d.nullable(d.string)),
  }),
);

type CompanionRole = 'projector' | 'draft-head';
type DownloadedFile = ReturnType<typeof filesDecoder>[number];

function filenameHint(name: string): CompanionRole | undefined {
  const clean = name.toLowerCase();
  if (!clean.endsWith('.gguf')) return undefined;
  if (
    /(?:^|[\/._-])(?:mmproj|(?:(?:mm|vision|audio|multimodal)[-_]?)?projector)(?:[\/._-]|$)/.test(
      clean,
    )
  )
    return 'projector';
  if (/(?:^|\/)mtp(?:[\/._-]|$)|(?:^|[._-])mtp[-_.]only(?:[._-]|$)/.test(clean))
    return 'draft-head';
  return undefined;
}
export function CompanionFiles({
  model,
  role,
  selected,
  label = 'Choose another file',
}: {
  model?: Artifact;
  role: CompanionRole;
  selected: (path: string) => void;
  label?: string;
}) {
  const [screen, setScreen] = useState<'files' | 'download' | null>(null);
  const [files, setFiles] = useState<ReturnType<typeof filesDecoder>>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [showUnverified, setShowUnverified] = useState(false);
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
  const visible = files
    .filter((file) => {
      if (file.status !== 'downloaded' || !file.local_path) return false;
      if (file.role && file.role !== role) return false;
      if (!file.role && file.registered_artifact_id) return false;
      const hint = filenameHint(file.name);
      return (
        (file.role === role || !hint || hint === role) &&
        `${file.repo}/${file.name}`
          .toLowerCase()
          .includes(query.trim().toLowerCase())
      );
    })
    .sort(
      (a, b) =>
        Number(pinned(b)) - Number(pinned(a)) ||
        Number(filenameHint(b.name) === role) -
          Number(filenameHint(a.name) === role) ||
        a.name.localeCompare(b.name),
    );
  const confirmed = visible.filter((file) => file.role === role);
  const candidates = visible.filter(
    (file) => !file.role && filenameHint(file.name) === role,
  );
  const unverified = visible.filter(
    (file) => !file.role && !filenameHint(file.name),
  );
  const renderFiles = (rows: DownloadedFile[]) => (
    <ul className="min-w-0 space-y-1">
      {rows.map((file) => (
        <li key={file.id} className="min-w-0">
          <Button
            type="button"
            variant="outline"
            className="h-auto min-w-0 w-full justify-start whitespace-normal text-left [overflow-wrap:anywhere]"
            onClick={() => {
              selected(file.local_path!);
              setScreen(null);
            }}
          >
            <span className="min-w-0">
              <span className="block">{file.name}</span>
              <span className="block text-xs text-muted-foreground">
                {file.repo} · {file.source_revision.slice(0, 8)}
                {pinned(file) ? ' · Same model revision' : ''}
              </span>
            </span>
          </Button>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          setShowUnverified(false);
          setQuery('');
          setScreen('files');
        }}
      >
        {label}
      </Button>
      {model?.repo && (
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
              ? `Choose downloaded ${labelForRole}`
              : 'Download companion files'
          }
          wide
          guardChanges={false}
          close={() => setScreen(null)}
        >
          <p>
            File type and model compatibility are different. Files from the
            selected model’s revision appear first.
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => setScreen(null)}
          >
            Return to setup
          </Button>
          {screen === 'download' && model?.repo ? (
            <>
              <RepositoryPage
                repo={model.repo}
                revision={model.source_revision || ''}
                jobs={jobs}
              />
              <Button type="button" onClick={() => setScreen('files')}>
                Choose downloaded file
              </Button>
            </>
          ) : (
            <>
              <Input
                type="search"
                aria-label="Filter downloaded files"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {error && <p role="alert">{error}</p>}
              {confirmed.length ? (
                renderFiles(confirmed)
              ) : (
                <p>No identified {labelForRole} files match.</p>
              )}
              {candidates.length > 0 && (
                <>
                  <p>Possible {labelForRole} files · filename only</p>
                  {renderFiles(candidates)}
                </>
              )}
              {unverified.length > 0 && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    aria-expanded={showUnverified}
                    onClick={() => setShowUnverified(!showUnverified)}
                  >
                    {showUnverified ? 'Hide' : 'Show'} unverified files
                  </Button>
                  {showUnverified && (
                    <>
                      <p>
                        These files have no confirmed type or compatibility.
                      </p>
                      {renderFiles(unverified)}
                    </>
                  )}
                </>
              )}
            </>
          )}
        </Dialog>
      )}
    </>
  );
}
