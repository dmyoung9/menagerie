import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  GitCompare,
  Share2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { usePortableLinkAction } from '@/hooks/use-portable-link-action';
import { Input } from '@/components/ui/input';
import { SharedImportFiles } from '@/components/shared-import-files';
import { ImportedSettingRow } from '@/components/effective-setting';
import type { RepositoryWeightFitOptions } from './variant-fit';
import { go, repoPath } from './navigation';
import { classifyFileName } from './repository-model';
import { Field, message, readApi } from './ui';
import { job } from './contracts';
import * as d from './decode';
import { useResourcePreview } from './hooks/use-resource-preview';
import {
  decodeShare,
  encodeShare,
  makeDeploymentShare,
  matchingArtifact,
  matchingBuild,
  portableLink,
  type DeploymentShare,
} from './share-links';
import type {
  Artifact,
  Deployment,
  HostSnapshot,
  Job,
  Registry,
  ResourcePreview,
} from './types';

const installedFiles = d.array(
  d.object({
    name: d.string,
    repo: d.string,
    source_revision: d.string,
    local_path: d.nullable(d.string),
    status: d.string,
    role: d.optional(d.nullable(d.string)),
    sha256: d.optional(d.nullable(d.string)),
  }),
);
const sharedFiles = d.array(
  d.object({
    name: d.string,
    size: d.nullable(d.number),
    installed: d.boolean,
    available_locally: d.boolean,
    role: d.string,
  }),
);

const settingLabels: Record<keyof DeploymentShare['config'], string> = {
  'ctx-size': 'Context size',
  parallel: 'Parallel requests',
  temp: 'Temperature',
  'top-k': 'Top K',
  'top-p': 'Top P',
  'min-p': 'Min P',
  'repeat-penalty': 'Repeat penalty',
  'presence-penalty': 'Presence penalty',
  'frequency-penalty': 'Frequency penalty',
  'batch-size': 'Batch size',
  'ubatch-size': 'Microbatch size',
  'gpu-layers': 'GPU layers',
  'n-cpu-moe': 'MoE layers on CPU',
  'n-cpu-ffn': 'FFN layers on CPU',
  'cpu-moe': 'Run MoE on CPU',
  'flash-attn': 'Flash attention',
  'cache-type-k': 'Key cache type',
  'cache-type-v': 'Value cache type',
  'spec-type': 'Speculative decoding',
  'draft-min': 'Minimum draft tokens',
  'draft-max': 'Maximum draft tokens',
};
const settingValue = (value: string | number | boolean) =>
  typeof value === 'boolean'
    ? value
      ? 'Yes'
      : 'No'
    : typeof value === 'number'
      ? value.toLocaleString()
      : value;

function DeploymentLinkAction({ value }: { value: string }) {
  const { canShare, share, copy, status } = usePortableLinkAction(value);
  const Icon = status === 'copied' ? Check : Copy;
  return (
    <div className="inline-flex flex-wrap gap-2">
      {canShare && (
        <Button type="button" variant="outline" onClick={() => void share()}>
          <Share2 aria-hidden="true" /> Share deployment link
        </Button>
      )}
      <Button type="button" variant="outline" onClick={() => void copy()}>
        <Icon aria-hidden="true" /> Copy deployment link
      </Button>
      <span className="sr-only" role="status">
        {status === 'copied' ? 'Link copied' : ''}
      </span>
      {status === 'manual' && (
        <Input
          aria-label="Select and copy link"
          value={value}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </div>
  );
}

export function DeploymentShareButton({
  row,
  data,
  host,
}: {
  row: Deployment;
  data: Registry;
  host: HostSnapshot;
}) {
  const [includeSystem, setIncludeSystem] = useState(false);
  const source = row.profile_snapshot ?? row;
  const model = data.models.find(
    (artifact) => artifact.id === source.artifact_id,
  );
  const runtime = data.runtimes.find(
    (engine) => engine.id === source.runtime_id,
  );
  const path = source.config.mmproj;
  const fallback =
    typeof path === 'string' &&
    path &&
    model?.repo &&
    model.source_revision &&
    path !== model.metadata?.projector?.path
      ? { path, repo: model.repo, revision: model.source_revision }
      : undefined;
  const [resolved, setResolved] = useState<{ key: string; name?: string }>();
  const key = fallback ? JSON.stringify(fallback) : '';
  useEffect(() => {
    if (!key) return;
    const selected = JSON.parse(key) as {
      path: string;
      repo: string;
      revision: string;
    };
    let active = true;
    readApi('/api/registry/downloaded_files', installedFiles).then(
      (files) => {
        const matches = files.filter(
          (file) =>
            file.repo.toLowerCase() === selected.repo.toLowerCase() &&
            file.source_revision === selected.revision &&
            file.local_path === selected.path &&
            file.status === 'downloaded' &&
            (file.role === 'projector' ||
              // Older downloads may not have a role. Only recover the exact
              // saved, checksummed mmproj at this repo and pinned revision.
              // The recipient still validates the manifest, hash, and role.
              (file.role == null &&
                /^[0-9a-f]{64}$/.test(file.sha256 ?? '') &&
                classifyFileName(file.name) === 'Projector candidate')),
        );
        if (active)
          setResolved({
            key,
            name: matches.length === 1 ? matches[0].name : undefined,
          });
      },
      () => {
        if (active) setResolved({ key });
      },
    );
    return () => {
      active = false;
    };
  }, [key]);
  const share = makeDeploymentShare(
    row,
    model,
    runtime,
    host,
    host.os_family ?? undefined,
    key && resolved?.key === key ? resolved.name : undefined,
  );
  if (!share || (key && resolved?.key !== key)) return null;
  const link = portableLink(
    'share?deployment=' +
      encodeShare({
        ...share,
        sender: includeSystem ? share.sender : undefined,
      }),
  );
  return (
    <div className="flex flex-wrap items-start gap-2">
      <DeploymentLinkAction key={link} value={link} />
      {share.sender && (
        <label className="flex min-h-8 items-center gap-1 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={includeSystem}
            onChange={(event) => setIncludeSystem(event.target.checked)}
          />
          Include hardware summary
        </label>
      )}
    </div>
  );
}

function systemSummary(sender: NonNullable<DeploymentShare['sender']>) {
  return [
    sender.os,
    sender.cores && sender.cores + ' logical CPUs',
    sender.ramGiB && sender.ramGiB + ' GiB RAM',
    sender.gpuGiB.length
      ? sender.gpuGiB.map((g) => g + ' GiB').join(' + ') + ' GPU memory'
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function localProjector(model: DeploymentShare['model'], artifact?: Artifact) {
  const projector = artifact?.metadata?.projector;
  if (!projector) return undefined;
  const matches = model.projector_path
    ? projector.name === model.projector_path
    : model.projector && projector.name.split('/').at(-1) === model.projector;
  return matches ? projector.path : undefined;
}
function fitSummary(
  preview: ResourcePreview | undefined,
  host: HostSnapshot,
  bytes?: number,
  projector?: string,
): [string, string, showAlternatives?: boolean] {
  const current = host.ts && !host.stale && Date.now() / 1000 - host.ts <= 10;
  const newest =
    preview?.sample_ts &&
    Date.now() / 1000 - preview.sample_ts <=
      Math.max(10, 2 * (preview.sample_seconds ?? 2));
  if (!current || (preview && !newest))
    return [
      'Waiting for hardware readings',
      'Fit isn’t available until there’s a fresh reading from this machine.',
    ];
  const est = preview?.members[0]?.estimate;
  if (preview && newest) {
    if (
      preview.gpus.some((g) => g.status === 'over_budget') ||
      (preview.ram_remaining_mib ?? 0) < 0
    )
      return [
        'Estimated over budget right now',
        'The saved settings exceed available memory after headroom. Free memory or adjust placement or context before loading.',
        true,
      ];
    if (
      est?.basis === 'observed' &&
      preview.gpus.length === 1 &&
      preview.gpus[0].status === 'within_budget' &&
      !projector &&
      preview.ram_remaining_mib !== null
    )
      return [
        'Likely fits',
        'Menagerie has matching local measurements and sees enough available GPU and system memory. This is not a launch guarantee.',
      ];
  }
  const cards = (host.gpus ?? []).flatMap((gpu) =>
    gpu.total_mib ? [gpu.total_mib] : [],
  );
  if (bytes && cards.length && bytes / 1048576 > Math.max(...cards))
    return [
      'Weights exceed one GPU',
      'The files alone exceed the largest GPU’s capacity. CPU offload or a verified multi-GPU configuration may work.',
      true,
    ];
  if (
    preview &&
    est &&
    est.peak_mib != null &&
    preview.gpus.length === 1 &&
    preview.gpus[0].status === 'within_budget' &&
    !projector
  )
    return [
      'Estimated GPU memory is within budget',
      est.kv_mib == null
        ? 'This estimate only includes weights. KV cache and runtime buffers still need memory.'
        : 'This is an estimate, not a verified load. Runtime buffers and system RAM can still change whether it runs.',
    ];
  return [
    'Fit not yet known',
    'Weights, context, and any companion files all affect fit. Install the exact files and pick a local engine to run the resource check.',
  ];
}

export function SharedDeploymentPage({
  payload,
  data,
  host,
  fitOptions,
  onQueued,
}: {
  payload: string;
  data: Registry;
  host: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
  onQueued: (row: Job) => void;
}) {
  const shared = useMemo(() => decodeShare(payload), [payload]);
  return shared ? (
    <ImportDeployment
      key={payload}
      shared={shared}
      data={data}
      host={host}
      fitOptions={fitOptions}
      onQueued={onQueued}
    />
  ) : (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold">Invalid deployment link</h1>
        <CardDescription>
          The link is incomplete or uses an unsupported share format. Nothing
          was changed. Ask the sender for a new link.
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

function ImportDeployment({
  shared,
  data,
  host,
  fitOptions,
  onQueued,
}: {
  shared: DeploymentShare;
  data: Registry;
  host: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
  onQueued: (row: Job) => void;
}) {
  const [name, setName] = useState(shared.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const engineCandidates = (order?: 'newer' | 'older') =>
    data.runtimes.filter(
      (candidate) =>
        candidate.trust &&
        candidate.capabilities?.formats?.includes('gguf') &&
        matchingBuild(shared.runtime, candidate, order),
    );
  const exact = engineCandidates();
  const newer = exact.length ? [] : engineCandidates('newer');
  const older = exact.length || newer.length ? [] : engineCandidates('older');
  const supported = exact.length ? exact : newer.length ? newer : older;
  const runtime = supported.length === 1 ? supported[0] : undefined;
  const needsUpdate =
    !runtime &&
    shared.runtime.source &&
    shared.runtime.backend &&
    data.runtimes.some(
      (candidate) =>
        candidate.managed?.source === shared.runtime.source &&
        candidate.managed?.backend === shared.runtime.backend,
    );

  const managedInstall = Boolean(
    !shared.runtime.repository &&
    ((shared.runtime.source &&
      shared.runtime.version &&
      shared.runtime.backend) ||
      (!shared.runtime.source &&
        shared.runtime.recipe &&
        /^[0-9a-f]{64}$/.test(shared.runtime.recipe))),
  );
  const importable =
    supported.length <= 1 && !needsUpdate && Boolean(runtime || managedInstall);
  const needsManualSetup =
    !runtime && !needsUpdate && !managedInstall && supported.length === 0;
  const artifact = data.models.find((a) => matchingArtifact(shared.model, a));
  const projector = localProjector(shared.model, artifact);
  const projectorLabel = shared.model.projector_path || shared.model.projector;
  const [filePlan, setFilePlan] = useState<ReturnType<typeof sharedFiles>>();
  const [filePlanError, setFilePlanError] = useState('');
  const [filePlanAttempt, setFilePlanAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    readApi('/api/shared-deployments/files', sharedFiles, {
      name: shared.name,
      share: shared,
    }).then(
      (files) => {
        if (active) setFilePlan(files);
      },
      () => {
        if (active)
          setFilePlanError(
            'Could not confirm the exact files for this import.',
          );
      },
    );
    return () => {
      active = false;
    };
  }, [shared, filePlanAttempt]);
  const ready = Boolean(projector || !projectorLabel) && !shared.model.draft;
  const config = {
    ...shared.config,
    ...(projector ? { mmproj: projector } : {}),
  };
  const resources = useResourcePreview(
    runtime && artifact && ready
      ? [
          {
            name: shared.name,
            gpu: null,
            configuration: {
              artifact_id: artifact.id,
              runtime_id: runtime.id,
              config,
              raw_args: [],
              catalog:
                shared.max_output_tokens !== undefined
                  ? { model: { limit: { output: shared.max_output_tokens } } }
                  : {},
            },
          },
        ]
      : [],
    host.ts,
  );
  const [verdict, caveat, showAlternatives] =
    artifact && runtime && ready && !resources.data && !resources.error
      ? [
          'Checking this machine…',
          'Comparing the shared setup with local hardware.',
        ]
      : fitSummary(resources.data, host, shared.model.bytes, projectorLabel);
  const runtimeName = [
    shared.runtime.engine,
    shared.runtime.version ?? shared.runtime.commit,
    shared.runtime.backend,
  ]
    .filter(Boolean)
    .join(' · ');
  const repo = repoPath(shared.model.repo, { revision: shared.model.revision });
  async function save() {
    if (!importable || !filePlan || !name.trim() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const entry = await readApi('/api/shared-deployments/import', job, {
        name: name.trim(),
        share: shared,
      });
      if (active.current) onQueued(entry);
    } catch (cause) {
      if (active.current) setError(message(cause));
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }
  const sender = shared.sender && systemSummary(shared.sender);
  const overrides = [
    ...Object.entries(shared.config).map(([key, value]) => [
      settingLabels[key as keyof DeploymentShare['config']],
      settingValue(value),
      key,
    ]),
    ...(shared.max_output_tokens !== undefined
      ? [['Max output tokens', settingValue(shared.max_output_tokens)]]
      : []),
    ['Unload when idle', `${shared.policy.idle_timeout}s`],
    ['Queue timeout', `${shared.policy.queue_timeout}s`],
    ['Priority', settingValue(shared.policy.priority)],
    ['Allow eviction', settingValue(shared.policy.allow_eviction)],
  ];
  return (
    <section
      className="max-w-7xl space-y-4"
      aria-label="Shared deployment review"
    >
      <a className="back-link" href="#/deployments">
        <ArrowLeft size={16} /> Deployments
      </a>
      <header className="space-y-1">
        <p className="text-sm text-muted-foreground">Shared deployment</p>
        <h1 className="break-words">{shared.name}</h1>
        <p className="text-sm text-muted-foreground">
          Review it on this machine before adding a copy.
        </p>
      </header>
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Download size={16} aria-hidden="true" /> Required model files
            </CardTitle>
            <CardDescription className="break-words">
              {shared.model.repo} · Revision {shared.model.revision.slice(0, 7)}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              The import needs every file shown. Menagerie reuses verified local
              copies and downloads the rest.
            </p>
            {filePlan ? (
              <SharedImportFiles
                files={filePlan}
                host={host}
                fitOptions={{
                  ...fitOptions,
                  partialOffloadSupported: runtime?.capabilities?.schema?.[
                    'gpu-layers'
                  ]
                    ? !runtime.capabilities.schema['gpu-layers'].cpu_only
                    : undefined,
                }}
              />
            ) : (
              <p role="status">{filePlanError || 'Checking exact files…'}</p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" type="button" onClick={() => go(repo)}>
                View repository
              </Button>
              {filePlanError && (
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => {
                    setFilePlanError('');
                    setFilePlanAttempt((n) => n + 1);
                  }}
                >
                  Retry file check
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <GitCompare size={16} aria-hidden="true" /> Overridden settings
            </CardTitle>
            <CardDescription>
              Values carried over from the shared deployment.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="divide-y border-y text-sm">
              {overrides.map(([label, value, key]) => (
                <ImportedSettingRow
                  key={key ?? label}
                  name={key ?? label}
                  fallback={label}
                  value={value}
                />
              ))}
            </dl>
            {shared.omitted && (
              <p className="mt-3 text-sm text-muted-foreground">
                Some sender-specific settings weren’t portable and were left
                out.
              </p>
            )}
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Will it run here?</CardTitle>
          <CardDescription>{runtimeName}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="font-semibold">{verdict}</p>
          <p>{caveat}</p>
          {showAlternatives && (
            <a
              href="#/models/discover"
              className="underline underline-offset-4"
            >
              Find a different model for this computer
            </a>
          )}
          {resources.error && (
            <p role="status">Resource check unavailable: {resources.error}</p>
          )}
          {sender && (
            <p className="text-muted-foreground">Sender’s system: {sender}</p>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Add a local copy</CardTitle>
          <CardDescription>
            Import reuses or downloads the exact pinned model files. It uses a
            matching engine and saves the deployment enabled without loading the
            model or replacing an existing setup. You can leave this page once
            the import is queued. Follow progress in Events.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Deployment name">
                <Input
                  value={name}
                  disabled={busy}
                  onChange={(event) => setName(event.target.value)}
                  maxLength={100}
                  required
                />
              </Field>
              <Field label="Engine build">
                <p>{runtimeName}</p>
                {runtime && runtime.name !== runtimeName && (
                  <p className="text-sm text-muted-foreground">
                    {runtime.name}
                  </p>
                )}
                <p className="text-sm text-muted-foreground">
                  {supported.length > 1
                    ? 'Multiple matching local engines. Resolve the duplicate installs before importing.'
                    : runtime
                      ? exact.length
                        ? 'Matching engine installed'
                        : older.length
                          ? 'Your engine build is older than the one in this link. You can import and try it; update the engine if you run into problems.'
                          : 'Newer engine installed'
                      : needsUpdate
                        ? 'Could not verify this installed build against the shared engine.'
                        : managedInstall
                          ? 'Import will install the exact managed build if available here.'
                          : 'Matching trusted engine not installed'}
                </p>
              </Field>
            </div>
            {needsManualSetup && (
              <div className="space-y-2 rounded-lg border p-3 text-sm">
                <p className="font-semibold">Set up this engine manually</p>
                {shared.runtime.repository ? (
                  <p>
                    Engine repository:{' '}
                    <a
                      href={'https://github.com/' + shared.runtime.repository}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all underline underline-offset-4"
                    >
                      {shared.runtime.repository}
                    </a>
                  </p>
                ) : (
                  <p>
                    This link doesn’t name an engine repository. Ask the sender
                    where to get their build.
                    {shared.runtime.sha256 && (
                      <>
                        {' '}
                        Expected SHA-256:{' '}
                        <code className="break-all">
                          {shared.runtime.sha256}
                        </code>
                      </>
                    )}
                  </p>
                )}
                <p>
                  Install the engine yourself. In{' '}
                  <a
                    href="#/engines/discover"
                    className="underline underline-offset-4"
                  >
                    Engines → Discover
                  </a>
                  , open <strong>Advanced install options</strong> and choose{' '}
                  <strong>Register existing engine</strong>. Trust it only if
                  you’ve verified where it came from. Then reopen this link to
                  import.
                </p>
              </div>
            )}
            {error && (
              <p role="alert" className="text-sm">
                {error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2 border-t pt-4">
              <Button
                type="button"
                variant="outline"
                onClick={() => go('deployments')}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!importable || !filePlan || !name.trim() || busy}
              >
                {busy ? 'Importing…' : 'Import deployment'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}
