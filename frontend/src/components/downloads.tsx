import { Download, Package } from 'lucide-react';
import { useRef, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button, buttonVariants } from '@/components/ui/button';
import { OperationProgress } from './operation-progress';
import { DownloadStop } from './download-stop';
import { date } from '@/ui';
import { repoPath } from '@/navigation';
import { downloadActive, modelDownloads } from '@/lib/model-downloads';
import type { Artifact, Deployment, Job } from '@/types';

function resultField(job: Job, key: 'id' | 'repo' | 'name') {
  if (!job.result || typeof job.result !== 'object') return undefined;
  const value = (job.result as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

export function Downloads({
  jobs,
  models,
  deployments,
  deploy,
  discover,
  retry,
  refresh,
}: {
  jobs: Job[];
  models: Artifact[];
  deployments: Deployment[];
  deploy: (modelId: string) => void;
  discover: () => void;
  retry: (id: string) => Promise<void>;
  refresh: () => void;
}) {
  const downloads = modelDownloads(jobs);
  const retried = new Set(downloads.map((job) => job.retry_of));
  const outstanding = useRef(new Set<string>());
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  async function retryDownload(id: string) {
    if (outstanding.current.has(id)) return;
    outstanding.current.add(id);
    setBusy((prior) => ({ ...prior, [id]: true }));
    setErrors((prior) => ({ ...prior, [id]: '' }));
    try {
      await retry(id);
    } catch (error) {
      setErrors((prior) => ({
        ...prior,
        [id]:
          error instanceof Error ? error.message : 'Could not queue the retry.',
      }));
    } finally {
      outstanding.current.delete(id);
      setBusy((prior) => ({ ...prior, [id]: false }));
    }
  }
  const groups = [
    { title: 'In progress', jobs: downloads.filter(downloadActive) },
    {
      title: 'Recent downloads',
      jobs: downloads.filter((job) => !downloadActive(job)),
    },
  ];
  return (
    <div className="mb-5 flex min-w-0 flex-col gap-6">
      {downloads.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-start gap-3 p-6">
            <Download className="size-5 text-muted-foreground" aria-hidden />
            <h2 className="font-semibold">No downloads yet</h2>
            <p className="text-muted-foreground">
              Find a model in Discover. You can follow the download here while
              you keep browsing.
            </p>
            <Button onClick={discover}>Discover models</Button>
          </CardContent>
        </Card>
      )}
      {groups.map(({ title, jobs: rows }) =>
        rows.length > 0 ? (
          <section key={title} className="flex min-w-0 flex-col gap-3">
            <h2 className="text-base font-semibold">{title}</h2>
            <ul className="flex min-w-0 flex-col gap-2">
              {rows.map((job) => {
                const resultId = resultField(job, 'id') ?? job.model_id;
                const model =
                  job.state === 'SUCCEEDED'
                    ? models.find((m) => m.id === resultId)
                    : undefined;
                const repo = job.repo || resultField(job, 'repo');
                const filename =
                  job.filename ||
                  (job.name === 'Download model'
                    ? resultField(job, 'name')
                    : undefined);
                const serving = model
                  ? deployments.filter((d) => d.artifact_id === model.id)
                  : [];
                const partial =
                  job.result &&
                  typeof job.result === 'object' &&
                  'failed' in job.result &&
                  typeof job.result.failed === 'number' &&
                  job.result.failed > 0;
                const failed = job.state === 'FAILED';
                const stopped = job.state === 'CANCELLED';
                const selection = job.download_selection;
                const canRetry =
                  (failed || stopped) &&
                  !retried.has(job.id) &&
                  Boolean(
                    selection &&
                    /^[a-f0-9]{40}$/.test(selection.source_revision),
                  );
                const returnToRepo =
                  (failed || stopped || Boolean(partial)) &&
                  !retried.has(job.id) &&
                  !canRetry &&
                  repo;
                return (
                  <li key={job.id} className="min-w-0">
                    <Card>
                      <CardContent className="flex min-w-0 flex-wrap items-start gap-x-4 gap-y-3 p-4">
                        <Package
                          className="mt-1 size-5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <div className="min-w-0 flex-[1_1_16rem] [overflow-wrap:anywhere]">
                          <h3 className="font-semibold">{repo || job.name}</h3>
                          {filename && (
                            <p className="mt-0.5 text-sm text-muted-foreground">
                              {filename === '__safetensors__'
                                ? 'Safetensors snapshot'
                                : filename}
                            </p>
                          )}
                          {selection?.draft && (
                            <p className="muted">
                              MTP draft head: {selection.draft}
                            </p>
                          )}
                          {selection?.projector && (
                            <p className="mt-0.5 text-xs text-muted-foreground">
                              Multimodal projector: {selection.projector}
                            </p>
                          )}
                          {failed && job.error && (
                            <p className="mt-1 text-sm font-medium">
                              {retried.has(job.id)
                                ? 'Previous attempt failed'
                                : 'Download failed'}
                            </p>
                          )}
                          {downloadActive(job) || job.error ? (
                            <OperationProgress job={job} />
                          ) : (
                            <p className="mt-1 text-sm text-muted-foreground">
                              {partial
                                ? 'Some files could not be downloaded'
                                : job.state === 'SUCCEEDED'
                                  ? model && !serving.length
                                    ? 'Installed · ready to deploy'
                                    : 'Download complete'
                                  : stopped
                                    ? 'Download cancelled'
                                    : 'Download failed'}
                              {' · '}
                              <time
                                dateTime={new Date(
                                  (job.ended_at || job.created_at) * 1000,
                                ).toISOString()}
                              >
                                {date(job.ended_at || job.created_at)}
                              </time>
                            </p>
                          )}
                        </div>
                        {errors[job.id] && (
                          <p
                            role="alert"
                            className="error-text w-full break-words"
                          >
                            Could not retry. {errors[job.id]}
                          </p>
                        )}
                        <DownloadStop job={job} refresh={refresh} />
                        {canRetry && (
                          <Button
                            size="sm"
                            disabled={busy[job.id]}
                            onClick={() => void retryDownload(job.id)}
                          >
                            {busy[job.id] ? 'Queuing…' : 'Retry download'}
                          </Button>
                        )}
                        {returnToRepo && (
                          <a
                            href={`#/${repoPath(repo.split('/').map(encodeURIComponent).join('/'), { returnTo: 'models/downloads' })}`}
                            className={buttonVariants({
                              variant: 'outline',
                              size: 'sm',
                            })}
                          >
                            Choose files again
                          </a>
                        )}
                        {model && (
                          <div className="flex flex-wrap items-center gap-2">
                            <a
                              href={`#/models/installed/${encodeURIComponent(model.id)}`}
                              className={buttonVariants({
                                variant: 'ghost',
                                size: 'sm',
                              })}
                            >
                              View model
                            </a>
                            {serving.length === 0 ? (
                              <Button
                                size="sm"
                                onClick={() => deploy(model.id)}
                              >
                                Deploy model
                              </Button>
                            ) : serving.length === 1 ? (
                              <a
                                className={buttonVariants({
                                  variant: 'outline',
                                  size: 'sm',
                                })}
                                href={`#/deployments/${encodeURIComponent(serving[0].unit_id || serving[0].id)}?member=${encodeURIComponent(serving[0].id)}`}
                              >
                                Open deployment
                              </a>
                            ) : null}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null,
      )}
    </div>
  );
}
