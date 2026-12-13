import { MakeRoom } from './components/make-room';
import { DeploymentName } from '@/components/deployment-icon';
import { ArrowRight, ArrowUpRight, Compass, Link2, Server } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  clientModelId,
  deploymentPresentation,
  runtimeOwner,
} from './deployment-presentation';
import type {
  Deployment,
  DeploymentActions,
  Job,
  ServingDeployment,
} from './types';

export function ModelHome({
  deployments,
  pools,
  installed,
  pendingDownload,
  actions,
  connect,
  discover,
  deploy,
}: {
  deployments: Deployment[];
  pools: ServingDeployment[];
  installed: boolean | null;
  pendingDownload?: Job;
  actions: DeploymentActions;
  connect: (id?: string) => void;
  discover: () => void;
  deploy: () => void;
}) {
  const entries = deployments.map((model) => ({
    model,
    view: deploymentPresentation(model, runtimeOwner(model, pools)),
  }));
  const listed = entries.filter(({ view }) => view.published);
  const resident = entries.filter(
    ({ view }) => view.memory === 'Loaded',
  ).length;
  const needsAttention = entries.filter(
    ({ view }) => view.memory === 'Load failed',
  );
  const available = listed.length > 0;
  const needsModel = deployments.length === 0 && installed === false;
  const firstDownload = needsModel ? pendingDownload : undefined;
  const firstDownloadFailed = firstDownload?.state === 'FAILED';
  const needsDeployment = deployments.length === 0 && installed === true;
  const primaryLoad =
    !available && entries.find(({ view }) => view.canLoad)?.model;
  const title = available
    ? `${listed.length} model${listed.length === 1 ? '' : 's'} available to clients`
    : firstDownload
      ? firstDownloadFailed
        ? 'Your model didn’t finish downloading'
        : 'Your model is downloading'
      : needsModel
        ? 'Find a model to run'
        : needsDeployment
          ? 'Deploy your first model'
          : deployments.length
            ? 'Get a model ready for clients'
            : 'Finding your models…';
  return (
    <div className="space-y-6">
      <section
        aria-label="Your model workspace"
        className="relative isolate overflow-hidden rounded-2xl border border-primary/30 bg-card px-5 py-6 sm:px-8 sm:py-9"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_at_top_right,var(--primary)_0%,transparent_65%)] opacity-20"
        />
        <div className="flex flex-wrap items-start justify-between gap-5">
          <div className="min-w-0 max-w-[42rem]">
            <p className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Server aria-hidden="true" className="size-4" /> Local model
              workspace
            </p>
            <h2 className="text-balance font-heading text-2xl font-semibold tracking-tight sm:text-4xl">
              {title}
            </h2>
            <p className="mt-3 text-sm text-muted-foreground">
              {available
                ? 'Connect an app to use your models. On-demand models don’t have to be loaded ahead of time.'
                : firstDownload
                  ? firstDownload.repo || firstDownload.name
                  : needsModel
                    ? 'Browse Hugging Face or add a model file you already have. It stays local when you run it.'
                    : needsDeployment
                      ? 'Your weights are installed. Deploy a model to make it accessible to your apps.'
                      : deployments.length
                        ? 'Review a model to load it, or check which deployments are disabled.'
                        : 'The dashboard will show what you can do as soon as the inventory arrives.'}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {available && (
              <Button onClick={() => connect()}>
                <Link2 data-icon="inline-start" /> Connect client
              </Button>
            )}
            {firstDownload && (
              <a href="#/models/downloads" className={buttonVariants()}>
                {firstDownloadFailed ? 'Resume setup' : 'View download'}
                <ArrowRight data-icon="inline-end" />
              </a>
            )}
            {needsModel && (
              <>
                <Button
                  variant={firstDownload ? 'outline' : 'default'}
                  onClick={discover}
                >
                  <Compass data-icon="inline-start" /> Discover models
                </Button>
              </>
            )}
            {needsDeployment && (
              <Button onClick={deploy}>
                Deploy model <ArrowRight data-icon="inline-end" />
              </Button>
            )}
            {primaryLoad && (
              <Button onClick={() => actions.load('deployments', primaryLoad)}>
                Review and load <ArrowRight data-icon="inline-end" />
              </Button>
            )}
            {deployments.length > 0 && (
              <a
                className={buttonVariants({ variant: 'outline' })}
                href="#/deployments"
              >
                Manage deployments <ArrowUpRight data-icon="inline-end" />
              </a>
            )}
          </div>
        </div>
      </section>

      {needsAttention.length > 0 && (
        <section
          className="rounded-xl border border-destructive/40 bg-card p-4"
          aria-label="Models that need attention"
        >
          <h2 className="font-heading text-base font-semibold">
            Needs attention
          </h2>
          <ul className="mt-2 space-y-2">
            {needsAttention.map(({ model }) => (
              <li
                key={model.id}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <span>{model.name} didn’t load.</span>
                <a
                  className="underline underline-offset-4"
                  href={`#/deployments/${model.id}`}
                >
                  View deployment
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {deployments.length > 0 && (
        <section aria-labelledby="home-deployments">
          <div className="section-heading">
            <h2 id="home-deployments">Deployments</h2>
            <span className="muted">{resident} loaded in memory</span>
          </div>
          <MakeRoom
            className="grid gap-3 md:grid-cols-2 xl:grid-cols-3"
            surface="grid"
            order={(available ? listed : entries)
              .slice(0, 6)
              .map(({ model }) => model.id)}
          >
            {(available ? listed : entries)
              .slice(0, 6)
              .map(({ model, view }) => (
                <Card
                  key={model.id}
                  data-make-room-item={model.id}
                  className="min-w-0"
                >
                  <CardContent className="flex h-full min-w-0 flex-col items-start gap-3">
                    <a
                      href={`#/deployments/${model.id}`}
                      className="max-w-full break-words font-heading text-lg font-medium underline-offset-4 hover:underline"
                    >
                      <DeploymentName deployment={model} />
                    </a>
                    <div className="flex flex-wrap gap-2 text-xs">
                      <span className="rounded-full bg-secondary px-2.5 py-1">
                        {view.published
                          ? 'Listed for clients'
                          : view.clientLabel}
                      </span>
                      <span className="rounded-full border px-2.5 py-1">
                        {view.clientHint || view.memory}
                      </span>
                    </div>
                    {view.published && (
                      <Button
                        variant="ghost"
                        className="-ml-2 mt-auto"
                        onClick={() => connect(clientModelId(model))}
                      >
                        Connect this model{' '}
                        <ArrowUpRight data-icon="inline-end" />
                      </Button>
                    )}
                  </CardContent>
                </Card>
              ))}
          </MakeRoom>
          {(available ? listed : entries).length > 6 && (
            <a
              href="#/deployments"
              className="mt-3 inline-flex items-center gap-1 underline underline-offset-4"
            >
              See all deployments <ArrowRight className="size-4" />
            </a>
          )}
        </section>
      )}
    </div>
  );
}
