import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Link2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { go, repoPath } from './navigation';
import { Dialog, Field, message, readApi } from './ui';
import { deployment, runtimeCapabilities } from './contracts';
import { useResourcePreview } from './hooks/use-resource-preview';
import { fetchSuggestedAlias } from './alias-suggestion';
import {
  decodeShare,
  encodeShare,
  makeDeploymentShare,
  matchingArtifact,
  matchingBuild,
  modelLinks,
  pastedSharePath,
  portableLink,
  type DeploymentShare,
} from './share-links';
import {
  acquireSharedDeployment,
  canResolveSharedBuild,
} from './shared-acquisition';
import type {
  Artifact,
  Deployment,
  HostSnapshot,
  Registry,
  ResourcePreview,
} from './types';

function CopyShareLink({ label, value }: { label: string; value: string }) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');
  async function copy() {
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(value);
      } else {
        const field = document.createElement('textarea');
        field.value = value;
        field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
        document.body.append(field);
        field.select();
        try {
          if (!document.execCommand('copy'))
            throw new Error('Clipboard not available');
        } finally {
          field.remove();
        }
      }
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }
  return (
    <div className="inline-flex flex-col gap-2">
      <Button type="button" variant="outline" onClick={() => void copy()}>
        {status === 'copied' ? <Check /> : <Link2 />} {label}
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

export function ModelShareButton({
  repo,
  revision,
}: {
  repo?: string | null;
  revision?: string | null;
}) {
  const links = repo && modelLinks(repo, revision);
  if (!links) return null;
  return (
    <div className="flex flex-wrap items-start gap-2">
      <CopyShareLink label="Copy Hugging Face link" value={links.huggingFace} />
      <CopyShareLink
        label="Copy Menagerie link"
        value={portableLink(links.path)}
      />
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
  const share = makeDeploymentShare(
    row,
    model,
    runtime,
    host,
    host.os_family ?? undefined,
  );
  if (!share) return null;
  const link = portableLink(
    'share?deployment=' +
      encodeShare({
        ...share,
        sender: includeSystem ? share.sender : undefined,
      }),
  );
  return (
    <div className="flex flex-wrap items-start gap-2">
      <CopyShareLink label="Copy deployment link" value={link} />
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

export function PasteShareButton() {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <Link2 /> Open shared link
      </Button>
      {open && (
        <Dialog
          title="Open shared link"
          close={() => setOpen(false)}
          guardChanges={false}
        >
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              const path = pastedSharePath(value);
              if (!path) return setError(true);
              setOpen(false);
              setError(false);
              setValue('');
              go(path);
            }}
          >
            <p className="text-sm text-muted-foreground">
              Paste a Menagerie model or deployment link to open it here.
            </p>
            <Field label="Shared Menagerie link">
              <Input
                value={value}
                aria-invalid={error}
                required
                onChange={(event) => {
                  setValue(event.target.value);
                  setError(false);
                }}
              />
            </Field>
            {error && (
              <p role="alert" className="text-sm">
                This isn’t a supported Menagerie share link.
              </p>
            )}
            <Button type="submit">Open here</Button>
          </form>
        </Dialog>
      )}
    </>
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
  return model.projector &&
    projector?.name.split('/').at(-1) === model.projector
    ? projector.path
    : undefined;
}
function fitSummary(
  preview: ResourcePreview | undefined,
  host: HostSnapshot,
  bytes?: number,
  projector?: string,
) {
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
  onCreated,
}: {
  payload: string;
  data: Registry;
  host: HostSnapshot;
  onCreated: (row: Deployment) => void;
}) {
  const shared = decodeShare(payload);
  return shared ? (
    <ImportDeployment
      key={payload}
      shared={shared}
      data={data}
      host={host}
      onCreated={onCreated}
    />
  ) : (
    <Card>
      <CardHeader>
        <h1 className="text-lg font-semibold">Invalid deployment link</h1>
        <CardDescription>
          The link is incomplete or uses an unsupported share format. Nothing
          was changed.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <PasteShareButton />
      </CardContent>
    </Card>
  );
}

function ImportDeployment({
  shared,
  data,
  host,
  onCreated,
}: {
  shared: DeploymentShare;
  data: Registry;
  host: HostSnapshot;
  onCreated: (row: Deployment) => void;
}) {
  const [name, setName] = useState(shared.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const active = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const exact = data.runtimes.filter(
    (candidate) =>
      candidate.trust &&
      candidate.capabilities?.formats?.includes('gguf') &&
      matchingBuild(shared.runtime, candidate),
  );
  const runtime = exact.length === 1 ? exact[0] : undefined;
  const importable =
    exact.length <= 1 &&
    Boolean(runtime || canResolveSharedBuild(shared.runtime));
  const artifact = data.models.find((a) => matchingArtifact(shared.model, a));
  const projector = localProjector(shared.model, artifact);
  const ready =
    Boolean(projector || !shared.model.projector) && !shared.model.draft;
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
              catalog: {},
            },
          },
        ]
      : [],
    host.ts,
  );
  const [verdict, caveat] =
    artifact && runtime && ready && !resources.data && !resources.error
      ? [
          'Checking this machine…',
          'Comparing the shared setup with local hardware.',
        ]
      : fitSummary(
          resources.data,
          host,
          shared.model.bytes,
          shared.model.projector,
        );
  const runtimeName = [
    shared.runtime.engine,
    shared.runtime.version ?? shared.runtime.commit,
    shared.runtime.backend,
  ]
    .filter(Boolean)
    .join(' · ');
  const repo = repoPath(shared.model.repo, { revision: shared.model.revision });
  async function save() {
    if (!importable || !name.trim() || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    const assertCurrent = () => {
      if (!active.current)
        throw new Error('Open the shared link again to continue.');
    };
    try {
      const acquired = await acquireSharedDeployment(
        shared,
        readApi,
        setProgress,
        assertCurrent,
      );
      const { artifact, runtime, projector, draft } = acquired;
      const config = {
        ...shared.config,
        ...(projector ? { mmproj: projector } : {}),
        ...(draft && shared.model.draft
          ? { [shared.model.draft.flag]: draft }
          : {}),
      };
      setProgress('Saving the disabled deployment…');
      const caps = await readApi(
        '/api/runtimes/' + encodeURIComponent(runtime.id) + '/capabilities',
        runtimeCapabilities,
      );
      if (draft && !caps.schema?.['spec-type']?.choices?.includes('draft-mtp'))
        throw new Error(
          'The selected engine does not advertise detached MTP support.',
        );
      const unsupported = Object.keys(config).filter(
        (key) => !caps.schema?.[key],
      );
      if (unsupported.length)
        throw new Error(
          'The selected engine does not advertise: ' +
            unsupported.join(', ') +
            '. Choose another build.',
        );
      const label = name.trim();
      const { alias } = await fetchSuggestedAlias(label);
      const occupied = new Set(data.serving?.map((d) => d.port));
      let port = 8120;
      while (occupied.has(port) && port <= 65535) port++;
      if (port > 65535) throw new Error('There are no free pool ports.');
      const policy = { ...shared.policy, residency: 'on-demand' };
      assertCurrent();
      const entry = await readApi('/api/model-setups', deployment, {
        name: label,
        alias,
        artifact_id: artifact.id,
        runtime_id: runtime.id,
        identifier_mode: 'generated',
        runtime_assignment: 'automatic',
        gpu: null,
        port: null,
        config,
        raw_args: [],
        catalog: {},
        enabled: false,
        ...policy,
        pool: {
          name: label + ' runtime',
          runtime_id: runtime.id,
          gpu: null,
          port,
          ...policy,
        },
      });
      if (active.current) onCreated(entry);
    } catch (cause) {
      if (active.current) setError(message(cause));
    } finally {
      pending.current = false;
      if (active.current) {
        setBusy(false);
        setProgress('');
      }
    }
  }
  const sender = shared.sender && systemSummary(shared.sender);
  return (
    <section
      className="max-w-4xl space-y-4"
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
      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Model files</CardTitle>
            <CardDescription>{shared.model.repo}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>
              {shared.model.variant ?? 'Pinned GGUF'} · Revision{' '}
              {shared.model.revision.slice(0, 7)}
            </p>
            {shared.model.projector && (
              <p>Projector: {shared.model.projector}</p>
            )}
            {shared.model.draft && <p>MTP draft: {shared.model.draft.path}</p>}
            <p role="status">
              {artifact
                ? ready
                  ? 'Exact model files found'
                  : 'Import will verify and acquire the exact companion files if needed'
                : 'Import will acquire the exact pinned files'}
            </p>
            <Button variant="outline" type="button" onClick={() => go(repo)}>
              View repository
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Will it run here?</CardTitle>
            <CardDescription>{runtimeName}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="font-semibold">{verdict}</p>
            <p>{caveat}</p>
            {resources.error && (
              <p role="status">Resource check unavailable: {resources.error}</p>
            )}
            {sender && (
              <p className="text-muted-foreground">Sender’s system: {sender}</p>
            )}
          </CardContent>
        </Card>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>Add a local copy</CardTitle>
          <CardDescription>
            Import reuses or downloads the exact pinned model files and matching
            managed engine. It saves a disabled deployment without starting it
            or replacing an existing setup. Keep this page open until it
            finishes.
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
                <p>{runtime?.name ?? runtimeName}</p>
                <p className="text-sm text-muted-foreground">
                  {exact.length > 1
                    ? 'Multiple matching local engines. Resolve the duplicate installs before importing.'
                    : runtime
                      ? 'Matching engine installed'
                      : importable
                        ? 'Import will install the exact managed build if available here.'
                        : 'Install the exact engine or ask for a link that identifies a managed build.'}
                </p>
              </Field>
            </div>
            <details className="text-sm">
              <summary>Settings in this link</summary>
              <dl className="mt-2 grid gap-y-2 sm:grid-cols-[1fr_1fr]">
                {Object.entries(shared.config).map(([key, value]) => (
                  <div key={key} className="flex gap-2">
                    <dt>{key}:</dt>
                    <dd>{String(value)}</dd>
                  </div>
                ))}
                <div>Unload when idle: {shared.policy.idle_timeout}s</div>
                <div>Queue timeout: {shared.policy.queue_timeout}s</div>
                <div>Priority: {shared.policy.priority}</div>
                <div>
                  Allow eviction: {shared.policy.allow_eviction ? 'Yes' : 'No'}
                </div>
              </dl>
            </details>
            {shared.omitted && (
              <p className="text-sm text-muted-foreground">
                Some settings specific to the sender were left out. Review the
                copy if you need to reproduce their setup exactly.
              </p>
            )}
            {progress && <p role="status">{progress}</p>}
            {error && (
              <p role="alert" className="text-sm">
                {error}
              </p>
            )}
            <Button
              type="submit"
              disabled={!importable || !name.trim() || busy}
            >
              {busy ? 'Importing…' : 'Import deployment'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </section>
  );
}
