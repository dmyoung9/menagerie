import { Download } from 'lucide-react';
import { useRef, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Button, buttonVariants } from '@/components/ui/button';
import { ActivityTimeline } from './activity-timeline';
import { repoPath } from '@/navigation';
import {
  downloadActive,
  jobResultObject,
  modelDownloads,
  partiallyDownloaded,
} from '@/lib/model-downloads';
import type { Artifact, Deployment, Job } from '@/types';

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

  function renderDownloadActions(job: Job) {
    const result = jobResultObject(job);
    const resultId = typeof result.id === 'string' ? result.id : job.model_id;
    const model =
      job.state === 'SUCCEEDED'
        ? models.find((m) => m.id === resultId)
        : undefined;
    const serving = model
      ? deployments.filter((d) => d.artifact_id === model.id)
      : [];
    const repo =
      job.repo || (typeof result.repo === 'string' ? result.repo : '');
    const partial = partiallyDownloaded(job);
    const failed = job.state === 'FAILED';
    const stopped = job.state === 'CANCELLED';
    const selection = job.download_selection;
    const canRetry =
      (failed || stopped) &&
      !retried.has(job.id) &&
      Boolean(selection && /^[a-f0-9]{40}$/.test(selection.source_revision));
    const returnToRepo =
      (failed || stopped || partial) &&
      !retried.has(job.id) &&
      !canRetry &&
      repo;
    const status = failed
      ? retried.has(job.id)
        ? 'Previous attempt failed'
        : 'Download failed'
      : stopped && !job.progress?.startsWith('Download cancelled')
        ? 'Download cancelled'
        : job.state === 'SUCCEEDED' && !partial
          ? model && !serving.length
            ? 'Installed · ready to deploy'
            : 'Download complete'
          : '';
    return (
      <>
        {status && <p className="me-auto text-muted-foreground">{status}</p>}
        {errors[job.id] && (
          <p role="alert" className="error-text w-full break-words">
            Could not retry. {errors[job.id]}
          </p>
        )}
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
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            Choose files again
          </a>
        )}
        {model && (
          <>
            <a
              href={`#/models/installed/${encodeURIComponent(model.id)}`}
              className={buttonVariants({ variant: 'ghost', size: 'sm' })}
            >
              View model
            </a>
            {serving.length === 0 ? (
              <Button size="sm" onClick={() => deploy(model.id)}>
                Deploy model
              </Button>
            ) : serving.length === 1 ? (
              <a
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
                href={`#/deployments/${encodeURIComponent(serving[0].unit_id || serving[0].id)}?member=${encodeURIComponent(serving[0].id)}`}
              >
                Open deployment
              </a>
            ) : null}
          </>
        )}
      </>
    );
  }

  if (!downloads.length)
    return (
      <Card>
        <CardContent className="flex flex-col items-start gap-3 p-6">
          <Download className="size-5 text-muted-foreground" aria-hidden />
          <h2 className="font-semibold">No downloads yet</h2>
          <p className="text-muted-foreground">
            Find a model in Discover. You can follow the download here while you
            keep browsing.
          </p>
          <Button onClick={discover}>Discover models</Button>
        </CardContent>
      </Card>
    );

  return (
    <div className="mb-5 flex min-w-0 flex-col gap-6">
      {[
        { title: 'In progress', jobs: downloads.filter(downloadActive) },
        {
          title: 'Recent downloads',
          jobs: downloads.filter((job) => !downloadActive(job)),
        },
      ].map(({ title, jobs: rows }) =>
        rows.length ? (
          <section key={title} className="flex min-w-0 flex-col gap-3">
            <h2 className="text-base font-semibold">{title}</h2>
            <ActivityTimeline
              events={[]}
              deployments={deployments}
              jobs={rows}
              refresh={refresh}
              scopeLabel={title + ' timeline'}
              renderDownloadActions={renderDownloadActions}
            />
          </section>
        ) : null,
      )}
    </div>
  );
}
