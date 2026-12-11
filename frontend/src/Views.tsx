import { CodeBlock } from '@/components/ui/code-block';
import { AppUpdates } from './AppUpdates';
import { AppUpdateInstall } from './AppUpdateInstall';
import type { RepositoryWeightFitOptions } from './variant-fit';
import { InstalledFileInventory } from '@/components/installed-file-inventory';
import {
  InstalledModelUpdateResults,
  InstalledModelUpdateReview,
} from './InstalledModelUpdates';
import { useInstalledModelUpdates } from '@/hooks/use-installed-model-updates';
import { ModelRemoval } from './ModelRemoval';
import { ModelStorageActions } from './ModelStorageActions';
import { StoragePage } from './StoragePage';
import {
  clientModelId,
  deploymentPresentation,
  runtimeOwner,
} from './deployment-presentation';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, FolderOpen, Info, Plus } from 'lucide-react';
import {
  active,
  api,
  CopyButton,
  Empty,
  Field,
  Menu,
  isRecord,
  message,
  mode,
  number,
  state,
  Status,
  Tabs,
  templateKindLabel,
  type Registry,
} from './ui';
import { DeploymentShareButton, ModelShareButton } from './Sharing';
import { ModelDetailHeader } from '@/components/model-detail-header';
import { ModelCard } from './ModelCard';
import { ResourceHistory } from '@/components/resource-history';
import {
  InstalledCapabilityEvidence,
  InstalledModelCard,
} from '@/components/installed-model-card';
import { InstalledVariants } from '@/components/installed-variants';
import { CapabilityBadges } from '@/components/capability-badges';
import { ActivityTimeline } from '@/components/activity-timeline';
import { DeploymentConfiguration } from '@/components/deployment-configuration';
import { DeploymentPerformance } from '@/components/deployment-performance';
import { DeploymentLiveUsage } from '@/components/deployment-live-usage';
import { DeploymentMemoryPlacement } from '@/components/deployment-memory-placement';
import { DeploymentLiveCards } from '@/components/deployment-live-cards';
import { RequestHistory } from '@/components/request-history';
import { HistorySettings } from '@/components/history-settings';
import { PolicyEditor } from './Operations';
import { EngineCatalog } from './EngineCatalog';
import { byteSize, parameterSize, quantization } from './variants';
import { useConfirmation } from '@/hooks/use-confirmation';
import type {
  AppStatus,
  Artifact,
  Deployment,
  DeploymentActions,
  HostSnapshot,
  Job,
  MetricSample,
  OperationEvent,
  Runtime,
  TemplateAssetPublic,
  TemplateSelection,
  TemplateSource,
} from './types';

import { go, repoPath } from './navigation';
import { readApi } from './ui';
import * as contracts from './contracts';
function InspectModel({ id }: { id: string }) {
  const [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <>
      <Button
        variant="outline"
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api(`/api/models/${id}/inspect`, {});
            setNotice(
              'Inspection queued. Results refresh automatically; see Activity for progress.',
            );
          } catch (e) {
            setNotice(message(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        Refresh capability metadata
      </Button>
      {notice && <p role="status">{notice}</p>}
    </>
  );
}
type Actions = DeploymentActions & {
  inspect: (title: string, value: unknown) => void;
};
export function ActivityFeed({
  events,
  deployments,
  jobs,
  limit,
  includeRequests,
  refresh,
}: {
  events: OperationEvent[];
  deployments: Pick<Deployment, 'id' | 'name' | 'unit_id'>[];
  jobs?: Job[];
  limit?: number;
  includeRequests?: boolean;
  refresh?: () => void;
}) {
  return (
    <ActivityTimeline
      includeRequests={includeRequests}
      refresh={refresh}
      events={events}
      deployments={deployments}
      jobs={jobs}
      limit={limit}
    />
  );
}
export function MemoryChart({ samples }: { samples: MetricSample[] }) {
  const [gpuIndex, setGpuIndex] = useState(0);
  const container = useRef<HTMLDivElement>(null),
    [width, setWidth] = useState(920);
  useEffect(() => {
    const observer = new ResizeObserver((entries) =>
      setWidth(Math.max(280, Math.min(920, entries[0].contentRect.width - 32))),
    );
    if (container.current) observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const gpus = samples.at(-1)?.gpus || [];
  const values = samples.filter(
    (s) => typeof s.gpus?.[gpuIndex]?.used_mib === 'number',
  );
  const max = values.at(-1)?.gpus?.[gpuIndex]?.total_mib;
  const start = values[0]?.ts,
    end = values.at(-1)?.ts;
  const points = values
    .map((s, i) => {
      const sampleTs = s.ts ?? 0;
      const sampleGpu = s.gpus?.[gpuIndex];
      const used =
        typeof sampleGpu?.used_mib === 'number' ? sampleGpu.used_mib : 0;
      const capacity = typeof max === 'number' && max > 0 ? max : 1;
      return `${50 + (end !== undefined && start !== undefined && end > start ? (sampleTs - start) / (end - start) : i / Math.max(1, values.length - 1)) * (width - 80)},${160 - (used / capacity) * 140}`;
    })
    .join(' ');
  return (
    <Card className="mb-5 min-w-0" ref={container}>
      <CardHeader className="flex-row items-center justify-between gap-3">
        <CardTitle>GPU memory</CardTitle>
        {gpus.length > 1 && (
          <NativeSelect
            aria-label="Chart GPU"
            value={gpuIndex}
            onChange={(e) => setGpuIndex(Number(e.target.value))}
          >
            {gpus.map((g, i: number) => (
              <NativeSelectOption key={i} value={i}>
                {g.name} · GPU {g.index ?? i}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}
      </CardHeader>
      <CardContent className="p-0">
        {values.length < 2 || !max ? (
          <p className="muted padded">Collecting memory history…</p>
        ) : (
          <>
            <svg
              className="chart"
              viewBox={`0 0 ${width} 205`}
              role="img"
              aria-label={'GPU ' + gpuIndex + ' memory history in GiB'}
            >
              {[0, 0.5, 1].map((f) => (
                <g key={f}>
                  <line
                    x1="50"
                    x2={width - 30}
                    y1={160 - f * 140}
                    y2={160 - f * 140}
                  />
                  <text x="38" y={164 - f * 140} textAnchor="end">
                    {number((max * f) / 1024)}
                  </text>
                </g>
              ))}
              <text x="50" y="12">
                GiB
              </text>
              <polyline points={points} />
              <text x="50" y="190">
                {start
                  ? new Date(start * 1000).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'Earlier'}
              </text>
              <text x={width - 30} y="190" textAnchor="end">
                {end
                  ? new Date(end * 1000).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })
                  : 'Now'}
              </text>
            </svg>
          </>
        )}
      </CardContent>
    </Card>
  );
}
export function DeploymentDetail({
  d,
  tab,
  data,
  host,
  metricsDelayed,
  actions,
  connect,
  events,
  saved,
}: {
  d: Deployment;
  tab: string;
  data: Registry;
  host: HostSnapshot;
  metricsDelayed?: boolean;
  actions: Actions;
  connect: (alias: string) => void;
  events: OperationEvent[];
  saved: () => void;
}) {
  const profile = d.profile_snapshot;
  const modelArtifact =
    data.models?.find((m) => m.id === profile?.artifact_id) || undefined;
  const [logs, setLogs] = useState(''),
    [error, setError] = useState('');
  const logRun = new URLSearchParams(window.location.hash.split('?')[1]).get(
    'run',
  );
  useEffect(() => {
    if (tab !== 'Logs') return;
    let alive = true;
    const load = () =>
      readApi(
        `/api/deployments/${d.id}/logs${logRun ? '?session_id=' + encodeURIComponent(logRun) : ''}`,
        contracts.logs,
      )
        .then((r) => {
          if (alive) {
            setLogs(r.text || 'No logs yet.');
            setError('');
          }
        })
        .catch((e) => {
          if (alive) setError(message(e));
        });
    void load();
    const timer = setInterval(load, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [tab, d.id, logRun]);
  const owner = runtimeOwner(d, data.serving || []);
  const display = deploymentPresentation(d, owner);
  const alias = clientModelId(d);
  const ownerActive = Boolean(
    owner && (active(owner) || owner.members.some(active)),
  );
  const { confirm, confirmation } = useConfirmation();
  const [deleting, setDeleting] = useState(false);
  const deleteBlocker =
    d.changes_pending || owner?.changes_pending
      ? 'Apply or discard pending changes before deleting this deployment.'
      : active(d) || ownerActive
        ? 'Unload the runtime before deleting this deployment.'
        : null;
  async function deleteDeployment() {
    if (deleting || deleteBlocker) return;
    if (
      !(await confirm(
        `Delete “${d.name}”? This removes its deployment settings and API model ID. The installed model files, engine, and any other deployments stay in place.`,
        'Delete deployment',
      ))
    )
      return;
    setDeleting(true);
    setError('');
    try {
      const path = owner
        ? `/api/deployment-sets/${owner.id}/members/${d.id}/remove?expected=${owner.revision}`
        : `/api/registry/deployments/${d.id}/delete`;
      await api(path, {});
      saved();
      go('deployments');
    } catch (err) {
      setError(message(err));
    } finally {
      setDeleting(false);
    }
  }
  return (
    <>
      {confirmation}
      <a className="back-link" href="#/deployments">
        <ArrowLeft size={16} />
        Deployments
      </a>
      <div className="page-head">
        <div>
          <h1>{d.name}</h1>
          <Status value={display.memory} />
        </div>
        <div className="actions">
          <DeploymentShareButton row={d} data={data} host={host} />
          {display.canLoad && (
            <Button
              type="button"
              onClick={() => actions.load('deployments', d)}
            >
              Review and load
            </Button>
          )}
          {owner && ownerActive && (
            <Button
              variant="outline"
              type="button"
              onClick={() => actions.stop('serving-deployments', owner)}
            >
              Unload shared runtime
            </Button>
          )}
          {!display.shared && active(d) && d.state !== 'STOPPING' && (
            <Button
              variant="outline"
              type="button"
              onClick={() => actions.stop('deployments', d)}
            >
              Unload
            </Button>
          )}
          {display.canToggle && (
            <Button
              variant={d.enabled ? 'outline' : 'default'}
              type="button"
              onClick={() => actions.enable(d, !d.enabled)}
            >
              {d.enabled ? 'Disable for clients' : 'Enable for clients'}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={deleting || Boolean(deleteBlocker)}
            onClick={() => void deleteDeployment()}
            aria-describedby={
              deleteBlocker ? 'delete-deployment-note' : undefined
            }
          >
            {deleting ? 'Deleting…' : 'Delete deployment'}
          </Button>
        </div>
      </div>
      {deleteBlocker && (
        <p className="muted mb-4" id="delete-deployment-note">
          {deleteBlocker}
        </p>
      )}
      {owner && (
        <p className="muted mb-4">
          Shares a runtime with {Math.max(0, owner.member_ids.length - 1)} other{' '}
          {owner.member_ids.length === 2 ? 'model' : 'models'}.{' '}
          <a
            className="underline underline-offset-4"
            href={`#/deployments/${owner.id}`}
          >
            Manage shared runtime
          </a>
        </p>
      )}
      {d.lifecycle?.failure && (
        <Alert variant="destructive" className="mb-5" role="alert">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 whitespace-pre-line">
            {d.lifecycle.failure}
          </AlertDescription>
        </Alert>
      )}
      <Tabs
        items={['Overview', 'Configuration', 'Activity', 'Requests', 'Logs']}
        value={tab}
        onChange={(t) =>
          go(
            'deployments/' +
              d.id +
              (t === 'Overview' ? '' : '/' + t.toLowerCase()),
          )
        }
      />
      {tab === 'Overview' && (
        <>
          <DeploymentLiveCards
            key={d.id}
            deployment={d}
            delayed={Boolean(metricsDelayed)}
          >
            <DeploymentMemoryPlacement
              deployment={d}
              delayed={Boolean(metricsDelayed)}
            />
          </DeploymentLiveCards>
          {!owner?.multi_model && (
            <DeploymentLiveUsage
              deployment={d}
              host={host}
              delayed={metricsDelayed}
            />
          )}
          {display.published && (
            <Card className="mb-5 gap-2 p-4">
              <CardContent className="flex flex-wrap items-center justify-between gap-3 p-0">
                <div className="min-w-0">
                  <h2 className="font-semibold">Available to clients</h2>
                  <p className="muted">
                    {display.clientHint
                      ? 'Connect now. Menagerie loads the model when a client sends its first request.'
                      : 'Use the model ID and gateway address in your client.'}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => connect(alias)}
                >
                  Connect this model
                </Button>
              </CardContent>
            </Card>
          )}
          <div className="stats">
            <Card className="mb-5 min-w-0 gap-0 p-5 flex flex-col gap-3">
              <CardHeader className="p-0 pb-3">
                <CardDescription>Context / request</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-0">
                <strong>
                  {number(profile?.catalog?.model?.limit?.context, 0)}
                </strong>
              </CardContent>
            </Card>
          </div>
          <div className="detail-grid">
            <Card className="mb-5 min-w-0 gap-0 p-5">
              <CardHeader className="p-0 pb-3">
                <CardTitle>Serving</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 p-0">
                <dl className="properties">
                  <dt>API model</dt>
                  <dd className="copy-value">
                    <code>{alias}</code>
                    <CopyButton value={alias} label="Copy API model" />
                  </dd>
                  <dt>Client discovery</dt>
                  <dd>
                    {display.clientLabel}
                    {display.clientHint ? ' · ' + display.clientHint : ''}
                  </dd>
                  <dt>Mode</dt>
                  <dd>{mode(d)}</dd>
                  {modelArtifact?.repo ? (
                    <>
                      <dt>Model</dt>
                      <dd className="copy-value">
                        <code>{modelArtifact.repo || modelArtifact.name}</code>
                        <button
                          type="button"
                          className="view-model"
                          onClick={() =>
                            go(
                              repoPath(modelArtifact.repo || '', {
                                revision:
                                  modelArtifact.source_revision || undefined,
                                returnTo:
                                  window.location.hash.slice(2) ||
                                  'deployments',
                              }),
                            )
                          }
                        >
                          View model
                        </button>
                      </dd>
                    </>
                  ) : null}
                  {d.residency === 'on-demand' && (
                    <>
                      <dt>Unload after idle</dt>
                      <dd>
                        {d.idle_timeout ? d.idle_timeout + ' seconds' : 'Never'}
                      </dd>
                    </>
                  )}
                  <dt>Automatic eviction</dt>
                  <dd>
                    {d.residency !== 'pinned' && d.allow_eviction
                      ? 'Allowed when idle'
                      : 'Not allowed'}
                  </dd>
                  {d.lifecycle?.last_stop_reason && (
                    <>
                      <dt>Last unload</dt>
                      <dd>{d.lifecycle.last_stop_reason}</dd>
                    </>
                  )}
                </dl>
              </CardContent>
            </Card>
          </div>
          <DeploymentPerformance deployment={d} />
          {profile?.artifact_id && (
            <ResourceHistory
              key={profile.artifact_id}
              artifactId={profile.artifact_id}
            />
          )}
        </>
      )}
      {tab === 'Configuration' && (
        <DeploymentConfiguration deployment={d} data={data} saved={saved} />
      )}
      {tab === 'Requests' && (
        <RequestHistory deploymentId={d.id} deployments={data.deployments} />
      )}
      {tab === 'Activity' && (
        <Card className="mb-5 min-w-0 gap-0 p-0">
          <CardContent className="p-0">
            <ActivityFeed
              events={events.filter((e) => e.deployment_id === d.id)}
              deployments={data.deployments || []}
            />
          </CardContent>
        </Card>
      )}
      {tab === 'Logs' && (
        <Card className="mb-5 min-w-0 gap-0 p-5">
          <CardContent className="p-0">
            {error && (
              <p className="error-text" role="alert">
                {error}
              </p>
            )}
            <CodeBlock
              title="Deployment logs"
              text={logs}
              copyLabel="Copy deployment logs"
              placeholder="Loading logs…"
            />
          </CardContent>
        </Card>
      )}
    </>
  );
}

export function ModelLibrary({
  data,
  host,
  fitOptions,
  selectedId,
  query,
  setQuery,
  create,
  inspect,
  discover,
  removed,
}: {
  data: Registry;
  host?: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
  selectedId?: string;
  query: string;
  setQuery: (q: string) => void;
  create: (id: string) => void;
  inspect: (title: string, value: Artifact) => void;
  discover: () => void;
  removed: () => void;
}) {
  const [format, setFormat] = useState(''),
    [capability, setCapability] = useState('');
  const selected = selectedId || '';
  const modelUpdates = useInstalledModelUpdates();
  const upstreamModels = (data.models || []).filter(
    (model) => model.source === 'huggingface',
  );
  const selectVariant = (id: string) => go('models/installed/' + id);
  const [modelSection, setModelSection] = useState('Overview');
  const { confirm, confirmation } = useConfirmation();
  const [modelDefault, setModelDefault] = useState<
      TemplateSelection | null | undefined
    >(undefined),
    [editingTemplate, setEditingTemplate] =
      useState<TemplateAssetPublic | null>(null),
    // Whether the custom-template editor is open. Distinct from which template
    // is being edited: "New custom template" opens it with no asset selected.
    [templateOpen, setTemplateOpen] = useState(false),
    [templateContent, setTemplateContent] = useState(''),
    [templateBusy, setTemplateBusy] = useState(false),
    [templateError, setTemplateError] = useState(''),
    [templateNotice, setTemplateNotice] = useState(''),
    [refreshingTemplates, setRefreshingTemplates] = useState(false);
  function quantLabel(m: Artifact) {
    const quant = quantization(m.name);
    return quant.quant !== 'Other / default'
      ? quant.quant + (quant.suffix !== 'None' ? '_' + quant.suffix : '')
      : m.quantization;
  }
  function chips(m: Artifact): string[] {
    const hints = m.discovered_capabilities || {};
    const params = parameterSize(m.repo || m.name);
    const quant = quantLabel(m);
    return [
      m.source === 'huggingface' ? 'Hugging Face' : 'Local file',
      m.format.toUpperCase(),
      params !== 'Unspecified' && params,
      quant && `Quantization: ${quant}`,
      m.architecture,
      byteSize(m.size_bytes ?? null),
      (typeof hints.reasoning === 'object'
        ? hints.reasoning.supported
        : hints.reasoning) && 'reasoning',
      hints.tools && 'tools',
      ...(hints.input || []),
    ].filter((value): value is string => typeof value === 'string');
  }
  const rows = (data.models || []).filter(
    (m) =>
      [m.name, m.repo, m.architecture]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (!format || m.format === format) &&
      (!capability || chips(m).includes(capability)),
  );
  const groups = new Map<string, Artifact[]>();
  for (const row of rows) {
    const key = row.repo ? `${row.source}:${row.repo}` : row.id;
    groups.set(key, [...(groups.get(key) || []), row]);
  }
  const current = data.models?.find((m) => m.id === selected);
  const projector = current?.metadata?.projector;
  const deploymentsUsingModel = (data.deployments || []).filter(
    (d) => d.profile_snapshot?.artifact_id === current?.id,
  );
  const referenced = deploymentsUsingModel.length > 0;
  const siblings = current
    ? (data.models || []).filter((m) =>
        current.repo
          ? m.repo === current.repo && m.source === current.source
          : m.id === current.id,
      )
    : [];
  useEffect(
    () => {
      if (!current) return;
      setModelDefault(current.template_default ?? null);
      setEditingTemplate(null);
      setTemplateOpen(false);
      setTemplateContent('');
      setTemplateError('');
      setTemplateNotice('');
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [current?.id],
  );
  if (!data.models?.length)
    return (
      <Empty title="No models yet">
        <div className="actions">
          <Button variant="default" type="button" onClick={discover}>
            Discover models
          </Button>
        </div>
      </Empty>
    );
  const templates = current?.templates || [];
  async function applyModelDefault(
    source: TemplateSource,
    asset_id: string | null,
  ) {
    if (!current) return;
    setModelDefault({ source, asset_id: asset_id ?? null });
    setTemplateError('');
    try {
      const saved = await api(`/api/models/${current.id}/template-default`, {
        source,
        asset_id: asset_id ?? null,
      });
      if (isRecord(saved) && isRecord(saved.template_default))
        setModelDefault(saved.template_default as TemplateSelection);
      setTemplateNotice('Model template default saved.');
    } catch (e) {
      setTemplateError(message(e));
    }
  }
  async function refreshTemplates() {
    if (!current) return;
    setRefreshingTemplates(true);
    setTemplateError('');
    try {
      await api(`/api/models/${current.id}/refresh-templates`, {});
      setTemplateNotice('Chat templates refreshed.');
    } catch (e) {
      setTemplateError(message(e));
    } finally {
      setRefreshingTemplates(false);
    }
  }
  async function startEditing(template: TemplateAssetPublic | null) {
    setTemplateError('');
    setEditingTemplate(template);
    setTemplateOpen(true);
    setTemplateContent('');
    if (template) {
      try {
        const full = await api(`/api/templates/${template.id}`);
        if (isRecord(full) && typeof full.content === 'string')
          setTemplateContent(full.content);
      } catch (e) {
        setTemplateError(message(e));
      }
    }
  }
  async function saveTemplate() {
    const content = templateContent.trim();
    if (!content) {
      setTemplateError('Template content is required.');
      return;
    }
    if (!current) return;
    setTemplateBusy(true);
    setTemplateError('');
    try {
      if (editingTemplate) {
        await api(`/api/templates/${editingTemplate.id}`, { content });
      } else {
        await api('/api/templates', { artifact_id: current.id, content });
      }
      setTemplateNotice(
        editingTemplate ? 'Custom template saved.' : 'Custom template created.',
      );
      setEditingTemplate(null);
      setTemplateOpen(false);
      setTemplateContent('');
    } catch (e) {
      setTemplateError(message(e));
    } finally {
      setTemplateBusy(false);
    }
  }
  async function deleteTemplate(template: TemplateAssetPublic) {
    if (
      !(await confirm(
        `Remove custom template “${template.name}”? Its content will be deleted.`,
      ))
    )
      return;
    try {
      await api(`/api/templates/${template.id}/delete`, {});
      setTemplateNotice('Custom template removed.');
      setEditingTemplate(null);
      setTemplateOpen(false);
    } catch (e) {
      setTemplateError(message(e));
    }
  }
  return (
    <>
      {confirmation}
      <InstalledModelUpdateReview updates={modelUpdates} />
      {!current && !selected && (
        <>
          <div className="toolbar">
            <Input
              className="search"
              type="search"
              aria-label="Search installed models"
              placeholder="Search models…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <NativeSelect
              aria-label="Filter model format"
              value={format}
              onChange={(e) => setFormat(e.target.value)}
            >
              <NativeSelectOption value="">All formats</NativeSelectOption>
              {[...new Set((data.models || []).map((m) => m.format))].map(
                (f) => (
                  <NativeSelectOption key={f}>{f}</NativeSelectOption>
                ),
              )}
            </NativeSelect>
            <NativeSelect
              aria-label="Filter model capability"
              value={capability}
              onChange={(e) => setCapability(e.target.value)}
            >
              <NativeSelectOption value="">All capabilities</NativeSelectOption>
              {['reasoning', 'tools', 'image', 'audio', 'video'].map((c) => (
                <NativeSelectOption key={c}>{c}</NativeSelectOption>
              ))}
            </NativeSelect>
            {upstreamModels.length > 0 && (
              <Button
                type="button"
                variant="outline"
                disabled={modelUpdates.busy}
                onClick={() => void modelUpdates.check(upstreamModels)}
              >
                {modelUpdates.busy
                  ? 'Checking for updates…'
                  : 'Check for updates'}
              </Button>
            )}
          </div>
          <InstalledModelUpdateResults
            models={upstreamModels}
            updates={modelUpdates}
            showName
          />
          <div className="catalog-grid">
            {[...groups].map(([key, models]) => {
              const m = models[0];
              const missing = models.filter(
                (item) => item.storage_missing?.length,
              ).length;
              const variants = models.map(quantLabel).filter(Boolean);
              const unique = (values: (string | null | undefined)[]) =>
                [...new Set(values.filter(Boolean))].join(' · ');
              const details = () => {
                setModelSection('Overview');
                go('models/installed/' + m.id);
              };
              return (
                <ModelCard
                  key={key}
                  name={m.repo || m.name}
                  source={
                    m.source === 'huggingface' ? 'Hugging Face' : 'Local file'
                  }
                  url={
                    m.source === 'huggingface' && m.repo
                      ? `https://huggingface.co/${m.repo}`
                      : undefined
                  }
                  hints={models.flatMap((model) =>
                    model.discovered_capabilities
                      ? [model.discovered_capabilities]
                      : [],
                  )}
                  facts={[
                    {
                      label: 'Variants',
                      value: (
                        <>
                          {models.length} installed
                          {variants.length > 0 && ` · ${unique(variants)}`}
                        </>
                      ),
                    },
                    {
                      label: 'Formats',
                      value: unique(
                        models.map((model) => model.format.toUpperCase()),
                      ),
                    },
                    ...(m.architecture
                      ? [
                          {
                            label: 'Architecture',
                            value: unique(
                              models.map((model) => model.architecture),
                            ),
                          },
                        ]
                      : []),
                    ...(models.length === 1 && m.size_bytes != null
                      ? [{ label: 'File size', value: byteSize(m.size_bytes) }]
                      : []),
                  ]}
                  status={
                    missing
                      ? `${missing} of ${models.length} need a download`
                      : undefined
                  }
                  actions={
                    <Button
                      type="button"
                      onClick={() =>
                        models.length === 1 && !m.storage_missing?.length
                          ? create(m.id)
                          : details()
                      }
                    >
                      {models.length === 1
                        ? m.storage_missing?.length
                          ? 'Download required'
                          : 'Deploy model'
                        : 'Choose variant'}
                    </Button>
                  }
                  shortcuts={
                    <>
                      <Button
                        variant="ghost"
                        size="icon-lg"
                        type="button"
                        aria-label="Details"
                        title="Details"
                        onClick={details}
                      >
                        <Info aria-hidden="true" />
                      </Button>
                      {m.repo && (
                        <Button
                          variant="ghost"
                          size="icon-lg"
                          type="button"
                          aria-label="Browse repository files"
                          title="Browse repository files"
                          onClick={() =>
                            go(
                              repoPath(m.repo || m.name, {
                                revision: m.source_revision || undefined,
                                returnTo: 'models/installed',
                              }),
                            )
                          }
                        >
                          <FolderOpen aria-hidden="true" />
                        </Button>
                      )}
                      {m.source === 'huggingface' &&
                        m.repo &&
                        /^[a-f0-9]{40}$/.test(m.source_revision ?? '') && (
                          <Button
                            variant="ghost"
                            size="icon-lg"
                            type="button"
                            aria-label="Publisher model card"
                            title="Publisher model card"
                            onClick={() => {
                              setModelSection('Model card');
                              go('models/installed/' + m.id);
                            }}
                          >
                            <BookOpen aria-hidden="true" />
                          </Button>
                        )}
                    </>
                  }
                />
              );
            })}
          </div>
          {!rows.length && <Empty title="No matching models" />}
        </>
      )}
      {!current && selected && (
        <Empty title="Installed model not found">
          <a href="#/models/installed">Back to installed models</a>
        </Empty>
      )}
      {current && (
        <section aria-label="Installed model details" className="max-w-6xl">
          <ModelDetailHeader
            title={current.repo?.split('/').at(-1) || current.name}
            eyebrow="Installed model"
            detail={current.repo && <span>{current.repo}</span>}
            returnTo="models/installed"
            backLabel="Installed models"
            actions={
              <>
                <ModelShareButton
                  repo={current.repo}
                  revision={current.source_revision}
                />
                {current.repo && (
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() =>
                      go(
                        repoPath(current.repo!, {
                          revision: current.source_revision || undefined,
                          returnTo: 'models/installed/' + current.id,
                        }),
                      )
                    }
                  >
                    Explore repository
                  </Button>
                )}
                {current.source === 'huggingface' && (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={modelUpdates.busy}
                    onClick={() => void modelUpdates.check([current])}
                  >
                    {modelUpdates.busy
                      ? 'Checking for updates…'
                      : 'Check for updates'}
                  </Button>
                )}
                {current.storage_missing?.length ? (
                  <Badge variant="secondary">Download required</Badge>
                ) : (
                  <Button type="button" onClick={() => create(current.id)}>
                    Deploy model
                  </Button>
                )}
              </>
            }
          />
          <InstalledModelUpdateResults
            models={[current]}
            updates={modelUpdates}
          />
          {!!current.storage_missing?.length && (
            <div className="mb-4">
              <ModelStorageActions
                key={current.id}
                model={current}
                refresh={removed}
              />
            </div>
          )}
          <Tabs
            label="Model detail sections"
            items={[
              'Overview',
              'Files',
              'Model card',
              'Chat templates',
              'Resource history',
            ]}
            value={modelSection}
            onChange={setModelSection}
          />
          {modelSection === 'Overview' && (
            <>
              <div className="grid gap-5 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
                <Card>
                  <CardHeader>
                    <CardTitle>
                      {siblings.length > 1
                        ? 'Choose installed weights'
                        : 'Installed weights'}
                    </CardTitle>
                    <CardDescription>
                      {siblings.length > 1
                        ? 'Choose a variant to inspect or deploy.'
                        : 'The variant installed on this machine.'}
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <InstalledVariants
                      models={siblings}
                      selected={selected}
                      select={selectVariant}
                    />
                    <div className="catalog-chips">
                      {chips(current)
                        .filter(
                          (c) =>
                            ![
                              'text',
                              'image',
                              'audio',
                              'video',
                              'reasoning',
                              'tools',
                            ].includes(c),
                        )
                        .map((c) => (
                          <Badge
                            variant="secondary"
                            className="max-w-full whitespace-normal break-words"
                            key={c}
                          >
                            {c}
                          </Badge>
                        ))}
                    </div>
                  </CardContent>
                </Card>
                <div className="space-y-5">
                  <Card>
                    <CardHeader>
                      <CardTitle>Capabilities</CardTitle>
                      <CardDescription>
                        Model and publisher evidence. A deployment still needs
                        the right companion and a compatible runtime.
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <CapabilityBadges
                        hints={current.discovered_capabilities}
                      />
                      <InstalledCapabilityEvidence
                        hints={current.discovered_capabilities}
                      />
                      {current.discovered_capabilities?.decision_model && (
                        <p className="mt-3 text-sm text-muted-foreground">
                          Typed decisions use <code>/v1/systemone</code>, not
                          chat completions.
                        </p>
                      )}
                      {current.discovered_capabilities?.output?.includes(
                        'audio',
                      ) && (
                        <p className="mt-3 text-sm text-muted-foreground">
                          For native speech streaming, use{' '}
                          <code>/v1/realtime</code> with a compatible llama.cpp
                          deployment.
                        </p>
                      )}
                      {projector && (
                        <p className="mt-3 text-sm">
                          <strong>Multimodal projector downloaded</strong>
                          <span className="block break-all text-muted-foreground">
                            {projector.name} · ready to select for a deployment.
                          </span>
                        </p>
                      )}
                    </CardContent>
                  </Card>
                  <Card>
                    <CardHeader>
                      <CardTitle>Deployments</CardTitle>
                    </CardHeader>
                    <CardContent>
                      {referenced ? (
                        deploymentsUsingModel.map((d) => (
                          <div
                            key={d.id}
                            className="flex items-center justify-between gap-2 border-b py-2 last:border-b-0"
                          >
                            <a
                              className="underline underline-offset-4"
                              href={`#/deployments/${d.id}`}
                            >
                              {d.name}
                            </a>
                            <Status value={state(d)} />
                          </div>
                        ))
                      ) : (
                        <p className="muted">
                          This variant has no deployments yet.
                        </p>
                      )}
                    </CardContent>
                  </Card>
                </div>
              </div>
            </>
          )}
          {modelSection === 'Model card' && (
            <InstalledModelCard
              repo={current.source === 'huggingface' ? current.repo : undefined}
              revision={current.source_revision}
            />
          )}
          {modelSection === 'Files' && (
            <Card className="overflow-clip">
              <CardHeader>
                <CardTitle>Model files</CardTitle>
                <CardDescription>
                  See which files belong to this variant and manage its
                  download.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <InstalledFileInventory
                  key={current.id}
                  model={current}
                  host={host}
                  fitOptions={fitOptions}
                  refresh={removed}
                />
                <div className="flex flex-wrap gap-2">
                  {!current.storage_missing?.length && (
                    <InspectModel key={current.id} id={current.id} />
                  )}
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() => inspect(current.name, current)}
                  >
                    Inspect metadata
                  </Button>
                  <ModelRemoval
                    key={'remove-' + current.id}
                    model={current}
                    removed={() => {
                      go('models/installed');
                      removed();
                    }}
                  />
                </div>
                {referenced && (
                  <div className="muted">
                    <p>
                      Removing this model also removes the deployments that use
                      it. You can review them before confirming:
                    </p>
                    <ul className="mt-2 space-y-1">
                      {deploymentsUsingModel.map((deployment) => (
                        <li key={deployment.id}>
                          <a
                            className="underline underline-offset-4"
                            href={`#/deployments/${deployment.id}`}
                          >
                            {deployment.name}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </CardContent>
            </Card>
          )}
          {modelSection === 'Resource history' && (
            <ResourceHistory key={current.id} artifactId={current.id} />
          )}
          {modelSection === 'Chat templates' && (
            <Card>
              <CardHeader>
                <CardTitle>Chat templates</CardTitle>
                <CardDescription>
                  Change how messages are formatted for this model. Existing
                  deployment overrides are unaffected.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <Field label="Model default">
                  <NativeSelect
                    value={
                      modelDefault && modelDefault.source !== 'automatic'
                        ? (modelDefault.asset_id ?? 'automatic')
                        : 'automatic'
                    }
                    onChange={(e) => {
                      const value = e.target.value;
                      if (value === 'automatic') {
                        applyModelDefault('automatic', null);
                      } else {
                        const t = templates.find((x) => x.id === value);
                        if (t) applyModelDefault(t.kind, t.id);
                      }
                    }}
                  >
                    <NativeSelectOption value="automatic">
                      Automatic (engine default)
                    </NativeSelectOption>
                    {templates.map((t) => (
                      <NativeSelectOption key={t.id} value={t.id}>
                        {templateKindLabel(t.kind)} · {t.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                {templates.length === 0 ? (
                  <p className="muted">
                    No chat templates available. Refresh after download or add a
                    custom template.
                  </p>
                ) : (
                  <ul className="template-list mb-3">
                    {templates.map((t) => (
                      <li key={t.id} className="text-sm">
                        <span className="mr-2 text-muted-foreground">
                          {templateKindLabel(t.kind)}
                        </span>
                        {t.name}
                        {t.status && t.status !== 'available' && (
                          <span className="ml-2 text-destructive-foreground">
                            ({t.status})
                          </span>
                        )}
                        {t.kind === 'custom' && (
                          <span className="ml-4 inline-flex gap-1">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => startEditing(t)}
                            >
                              Edit
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => deleteTemplate(t)}
                            >
                              Delete
                            </Button>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    type="button"
                    disabled={refreshingTemplates}
                    onClick={refreshTemplates}
                  >
                    {refreshingTemplates ? 'Refreshing…' : 'Refresh templates'}
                  </Button>
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() => startEditing(null)}
                  >
                    New custom template
                  </Button>
                </div>
                {(templateError || templateNotice) && (
                  <p
                    role="status"
                    className={
                      templateError
                        ? 'text-destructive-foreground'
                        : 'text-success-foreground'
                    }
                  >
                    {templateError || templateNotice}
                  </p>
                )}
                {templateOpen && (
                  <details
                    className="mt-2"
                    open
                    onToggle={(e) =>
                      setTemplateOpen((e.target as HTMLDetailsElement).open)
                    }
                  >
                    <summary>
                      {editingTemplate
                        ? `Edit “${editingTemplate.name}”`
                        : 'New custom template'}
                    </summary>
                    <textarea
                      className="mb-2 h-48 w-full rounded-md border border-neutral-300 bg-white p-2 font-mono text-sm"
                      placeholder='Paste a Jinja chat template, e.g. {{" - prompt }}{{ - ... }}'
                      value={templateContent}
                      onChange={(e) => setTemplateContent(e.target.value)}
                    />
                    <div className="dialog-actions">
                      <Button
                        variant="outline"
                        type="button"
                        onClick={() => {
                          setEditingTemplate(null);
                          setTemplateOpen(false);
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        variant="default"
                        type="button"
                        disabled={templateBusy || !templateContent.trim()}
                        onClick={saveTemplate}
                      >
                        {templateBusy ? 'Saving…' : 'Save template'}
                      </Button>
                    </div>
                  </details>
                )}
              </CardContent>
            </Card>
          )}
        </section>
      )}
    </>
  );
}

export function ActivityPage({
  tab,
  jobs,
  events,
  deployments,
  refreshJobs,
  filterType,
  filterOutcome,
  request,
}: {
  tab: string;
  jobs: Job[];
  events: OperationEvent[];
  deployments: Deployment[];
  refreshJobs: () => void;
  filterType?: string;
  filterOutcome?: string;
  request?: string;
}) {
  return (
    <>
      <Tabs
        items={['Events', 'Requests']}
        value={tab}
        onChange={(t) => go('activity/' + t.toLowerCase())}
      />
      {tab === 'Events' && (
        <ActivityTimeline
          events={events}
          filters
          includeRequests
          filterType={filterType}
          filterOutcome={filterOutcome}
          deployments={deployments}
          jobs={jobs}
          refresh={refreshJobs}
        />
      )}
      {tab === 'Requests' && (
        <RequestHistory
          key={request}
          initialSearch={request}
          deployments={deployments}
        />
      )}
    </>
  );
}

export function SettingsPage({
  tab,
  data,
  status,
  refreshUpdateStatus,
  actions,
  savePolicy,
  purge,
  backup,
  install,
  pull,
  engineQueued,
}: {
  tab: string;
  data: Registry;
  status: AppStatus | null;
  refreshUpdateStatus: () => void;
  actions: Actions;
  savePolicy: (value: import('./types').HostPolicyDraft) => Promise<void>;
  purge: () => void;
  backup: () => void;
  install: () => void;
  pull: () => void;
  engineQueued?: (recipeId: string, receipt: Job) => void;
}) {
  const { confirm, confirmation } = useConfirmation();
  const [notice, setNotice] = useState(''),
    [policyBusy, setPolicyBusy] = useState(false);
  async function removeEngine(runtime: Runtime) {
    if (
      !(await confirm(
        `Remove ${runtime.name} and its installed files? Referenced engines cannot be removed.`,
      ))
    )
      return;
    try {
      await api(
        `/api/registry/runtimes/${runtime.id}/delete?remove_files=true`,
        {},
      );
      setNotice('Engine removed.');
    } catch (e) {
      setNotice(message(e));
    }
  }
  return (
    <>
      {confirmation}
      <Tabs
        items={['Engines', 'Host', 'Storage', 'History', 'Recovery', 'Updates']}
        value={tab}
        onChange={(t) => go('settings/' + t.toLowerCase())}
      />
      {tab === 'Storage' && <StoragePage />}
      {tab === 'Updates' && (
        <AppUpdates
          serverVersion={status?.version}
          refreshServer={refreshUpdateStatus}
          action={(data, onInstalled) => (
            <AppUpdateInstall
              onInstalled={onInstalled}
              method={data.installed.method}
              canUpdate={data.can_update ?? false}
              target={
                data.status === 'update_available' && !data.checking
                  ? (data.latest?.version ?? null)
                  : null
              }
              releaseUrl={data.latest?.release_url}
            />
          )}
        />
      )}
      {tab === 'Engines' && (
        <>
          <EngineCatalog
            runtimes={data.runtimes || []}
            jobs={data.jobs}
            installQueued={engineQueued}
            actions={
              <>
                <Button
                  variant="outline"
                  onClick={() => actions.edit('runtimes')}
                >
                  <Plus data-icon="inline-start" />
                  Register existing engine
                </Button>
                <Button variant="outline" onClick={install}>
                  Build from source
                </Button>
                <Button variant="outline" onClick={pull}>
                  Pull image
                </Button>
              </>
            }
          />
          <h2>Installed engines</h2>
          {notice && <p role="status">{notice}</p>}
          <div className="engine-list">
            {(data.runtimes || []).map((r) => (
              <section className="engine-row" key={r.id}>
                <div>
                  <h3>{r.name}</h3>
                  <p className="muted">{r.engine}</p>
                </div>
                <div>
                  <Badge
                    variant="secondary"
                    className="max-w-full whitespace-normal break-words"
                  >
                    {r.managed ? 'Managed' : r.execution_kind}
                  </Badge>
                </div>
                <div className="card-actions">
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() => actions.inspect(r.name, r)}
                  >
                    Details
                  </Button>
                  <Menu label={'Actions for ' + r.name}>
                    <DropdownMenuItem
                      onClick={() => actions.edit('runtimes', r)}
                    >
                      Edit
                    </DropdownMenuItem>
                    {r.managed ? (
                      <DropdownMenuItem onClick={() => removeEngine(r)}>
                        Remove engine files
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem
                        onClick={() => actions.edit('runtimes', r, true)}
                      >
                        Duplicate
                      </DropdownMenuItem>
                    )}
                  </Menu>
                </div>
              </section>
            ))}
          </div>
          {!data.runtimes?.length && <Empty title="No engines installed" />}
        </>
      )}
      {tab === 'History' && <HistorySettings />}
      {tab === 'Host' && status && (
        <Card className="mb-5 min-w-0 gap-0 p-5">
          <CardContent className="p-0">
            {notice && <p role="status">{notice}</p>}
            <PolicyEditor
              initial={status.settings}
              busy={policyBusy}
              purge={purge}
              embedded
              save={async (value) => {
                setPolicyBusy(true);
                setNotice('');
                try {
                  await savePolicy(value);
                  setNotice('Policy saved');
                } catch (e) {
                  setNotice(message(e));
                } finally {
                  setPolicyBusy(false);
                }
              }}
            />
          </CardContent>
        </Card>
      )}
      {tab === 'Recovery' && (
        <Card className="mb-5 min-w-0 gap-0 p-5">
          <CardHeader className="p-0 pb-3">
            <CardTitle>Registry backup</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 p-0">
            <p className="muted">
              Includes configuration and history, not model files.
            </p>
            <Button variant="outline" type="button" onClick={backup}>
              Create backup
            </Button>
            <details>
              <summary>Storage</summary>
              <code className="path">{status?.state_path}</code>
            </details>
          </CardContent>
        </Card>
      )}
    </>
  );
}
