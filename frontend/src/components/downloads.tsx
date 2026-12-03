import { Download, Package } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Button, buttonVariants } from '@/components/ui/button';
import { OperationProgress } from './operation-progress';
import { date } from '@/ui';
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
}: {
  jobs: Job[];
  models: Artifact[];
  deployments: Deployment[];
  deploy: (modelId: string) => void;
  discover: () => void;
}) {
  const downloads = jobs
    .filter(
      (job) =>
        job.operation === 'download' ||
        job.operation === 'download_files' ||
        (!job.operation && job.name.startsWith('Download ')),
    )
    .sort((a, b) => b.created_at - a.created_at);
  const active = (job: Job) => ['RUNNING', 'QUEUED'].includes(job.state);
  const groups = [
    { title: 'In progress', jobs: downloads.filter(active) },
    {
      title: 'Recent downloads',
      jobs: downloads.filter((job) => !active(job)),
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
                              {filename}
                            </p>
                          )}
                          {active(job) || job.error ? (
                            <OperationProgress job={job} />
                          ) : (
                            <p className="mt-1 text-sm text-muted-foreground">
                              {partial
                                ? 'Some files could not be downloaded'
                                : job.state === 'SUCCEEDED'
                                  ? model && !serving.length
                                    ? 'Installed · ready to deploy'
                                    : 'Download complete'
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
