import { AppUpdateFooter, AppUpdateOverview } from './AppUpdateNotices';
import { CompareDeployments } from './CompareDeployments';
import {
  clientModelId,
  deploymentPresentation,
  runtimeOwner,
} from './deployment-presentation';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Card,
  CardHeader,
  CardDescription,
  CardContent,
} from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  SidebarProvider,
  Sidebar,
  SidebarHeader,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarMenuBadge,
  SidebarInset,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from 'sonner';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  CpuAi,
  CircuitBoard,
  Cog,
  Server,
  Plug,
  Plus,
  RefreshCw,
  Settings,
  X,
} from 'lucide-react';
import { ModelCatalog } from './ModelCatalog';
import { ModelHome } from './ModelHome';
import { OverviewLive } from './OverviewLive';
import { useCatalogSearch } from './hooks/use-catalog-search';
import { SharedDeploymentPage } from './Sharing';
import { RepositoryPage } from './RepositoryPage';
import { readApi } from './ui';
import * as contracts from './contracts';
import { array } from './decode';
import { EnginesPage } from './EnginesPage';
import { DeploymentWizard } from './DeploymentWizard';
import { LiveResources } from './Resources';
import { memory } from '@/lib/formatters';
import { Downloads } from '@/components/downloads';
import { OperationProgress } from '@/components/operation-progress';
import { DownloadStop } from '@/components/download-stop';
import {
  partiallyDownloaded,
  pendingFirstDownload,
} from '@/lib/model-downloads';
import { ProcessResources } from '@/components/process-resources';
import { TelemetrySeries } from '@/components/charts/telemetry-series';
import { Editor } from './Editors';
import { PoolWizard } from './PoolWizard';
import { applyConfiguration } from './configuration-apply';
import { useConfirmation } from '@/hooks/use-confirmation';
import { editable } from './editor-state';
import { Connections } from './Connections';
import { LaunchReview, PolicyEditor, SourceBuild } from './Operations';
import {
  DeploymentSetEditor,
  MultiDeploymentDetail,
  PoolSection,
  ConfiguredModels,
} from './ServingDeployments';
import {
  ActivityFeed,
  EventsPage,
  DeploymentDetail,
  ModelLibrary,
  SettingsPage,
} from './Views';
import { go, canNavigate, eventsPath } from './navigation';
import { api, Dialog, Empty, Field, Json, message, number, Tabs } from './ui';
import brandLogo from './assets/logo-mono.png';
import type {
  AppStatus,
  Artifact,
  DeploymentSet,
  EditableSource,
  HostSnapshot,
  Job,
  MetricSample,
  ModalState,
  OperationEvent,
  Registry,
  Runtime,
  ServingDeployment,
} from './types';

const navigationGroups = [
  { links: [{ id: 'overview', label: 'Overview', icon: Activity }] },
  {
    label: 'Run',
    links: [
      { id: 'models', label: 'Models', icon: CpuAi },
      { id: 'engines', label: 'Engines', icon: Cog },
      { id: 'deployments', label: 'Deployments', icon: Server },
      { id: 'connections', label: 'Connections', icon: Plug },
    ],
  },
  {
    label: 'Operate',
    links: [
      { id: 'events', label: 'Events', icon: RefreshCw },
      { id: 'hardware', label: 'Hardware', icon: CircuitBoard },
      { id: 'settings', label: 'Settings', icon: Settings },
    ],
  },
];
const navigation = navigationGroups.flatMap((group) => group.links);
function MainNavigation({
  page,
  busyCount,
}: {
  page: string;
  busyCount: number;
}) {
  const { setOpenMobile } = useSidebar();
  return (
    <nav aria-label="Main navigation">
      {navigationGroups.map(({ label, links }) => (
        <SidebarGroup key={label || 'overview'}>
          {label && <SidebarGroupLabel>{label}</SidebarGroupLabel>}
          <SidebarMenu aria-label={label}>
            {links.map((n) => (
              <SidebarMenuItem key={n.id}>
                <SidebarMenuButton
                  isActive={page === n.id}
                  onClick={() => setOpenMobile(false)}
                  render={
                    <a
                      href={'#/' + n.id}
                      aria-current={page === n.id ? 'page' : undefined}
                    />
                  }
                >
                  <n.icon />
                  <span>{n.label}</span>
                </SidebarMenuButton>
                {n.id === 'events' && busyCount > 0 && (
                  <SidebarMenuBadge>{busyCount}</SidebarMenuBadge>
                )}
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      ))}
    </nav>
  );
}
const titleCase = (s: string) =>
  s ? s.charAt(0).toUpperCase() + s.slice(1) : '';
function useRoute() {
  const readRoute = () => {
    const parts = window.location.hash.slice(2).split('?')[0].split('/');
    // Old engine-management links still open engine management.
    if (parts[0] === 'settings' && parts[1] === 'engines') {
      window.history.replaceState(
        null,
        '',
        window.location.hash.replace(/^#\/settings\/engines/, '#/engines'),
      );
      return ['engines'];
    }
    // Both old deployment timelines now land on the same Events tab.
    if (
      parts[0] === 'deployments' &&
      ['activity', 'requests'].includes(parts[2])
    ) {
      parts[2] = 'events';
      window.history.replaceState(
        null,
        '',
        window.location.hash.replace(
          /^(#\/deployments\/[^/?]+)\/(?:activity|requests)(?=$|\?)/,
          '$1/events',
        ),
      );
    }
    // The retired Advanced tab now lives inside Configuration cards.
    if (parts[0] === 'deployments' && parts[2] === 'advanced') {
      parts[2] = 'configuration';
      window.history.replaceState(
        null,
        '',
        window.location.hash.replace('/advanced', '/configuration'),
      );
    }
    return parts;
  };
  // Query params live after `?` on the raw hash; `readRoute` drops them because
  // it splits on `/`. Parse them separately so deep links can carry `revision`
  // and `returnTo`.
  const readHashQuery = (): Record<string, string> => {
    const raw = window.location.hash.slice(2).split('?')[1] || '';
    return Object.fromEntries(new URLSearchParams(raw));
  };
  const [route, setRoute] = useState(() => readRoute());
  const [hashQuery, setHashQuery] = useState<Record<string, string>>(() =>
    readHashQuery(),
  );
  useEffect(() => {
    let previous = window.location.hash,
      pending = false;
    const change = async () => {
      if (pending) return;
      pending = true;
      if (await canNavigate()) {
        setRoute(readRoute());
        setHashQuery(readHashQuery());
        previous = window.location.hash;
      } else window.history.replaceState(null, '', previous || '#/overview');
      pending = false;
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  return { route, hashQuery };
}

type SliceKey = 'status' | 'models' | 'runtimes' | 'jobs';

/** Dashboard sources, fetched independently. A slice that errors or
 * is slow keeps its last-good value and only its own error/loading state. */
const ENDPOINTS: Record<
  SliceKey,
  { path: string; decode: (value: unknown, path?: string) => unknown }
> = {
  status: { path: '/api/status', decode: contracts.status },
  models: { path: '/api/registry/models', decode: array(contracts.artifact) },
  runtimes: {
    path: '/api/registry/runtimes',
    decode: array(contracts.runtime),
  },
  jobs: { path: '/api/registry/jobs', decode: array(contracts.job) },
};

const SLICE_KEYS = Object.keys(ENDPOINTS) as SliceKey[];

/** Slices a mutation to the named resource invalidates. Unmapped kinds fall
 * back to a full refresh; the 5 s polling fallback keeps the registry
 * consistent either way. */
const affectedSlices = (kind?: string): SliceKey[] => {
  if (!kind) return SLICE_KEYS;
  switch (kind) {
    case 'models':
    case 'artifacts':
      return ['models'];
    case 'runtimes':
      return ['runtimes'];
    case 'deployments':
    case 'serving-deployments':
    case 'deployment_sets':
    case 'deployment-set':
    case 'pool-wizard':
      return ['status'];
    case 'settings':
    case 'policy':
      return ['status'];
    default:
      return SLICE_KEYS;
  }
};

const BUSY_STATES: ReadonlyArray<string> = ['QUEUED', 'RUNNING', 'STOPPING'];

const completedJobSlices = (job: Job): SliceKey[] => {
  if (job.operation === 'shared_deployment_import')
    return ['status', 'runtimes', 'models'];
  if (job.engine_recipe_id) return ['runtimes'];
  if (
    job.operation === 'download' ||
    job.operation === 'local-model' ||
    job.repo !== undefined ||
    job.filename !== undefined
  ) {
    return ['models'];
  }
  if (job.deployment_id !== undefined) return ['status'];
  const name = job.name || '';
  if (/^build runtime/i.test(name) || /^pull runtime/i.test(name)) {
    return ['runtimes'];
  }
  if (job.model_id !== undefined) return ['models'];
  return SLICE_KEYS;
};

/** Typed payload for each slice; the keyed state maps to it one-to-one. */
type SliceData = {
  status: AppStatus | null;
  models: Artifact[];
  runtimes: Runtime[];
  jobs: Job[];
};
type Slice<T> = {
  data: T;
  error: string | null;
  updatedAt: number | null;
};
type Slices = { [K in keyof SliceData]: Slice<SliceData[K]> };
/** The union of every slice's data shape; enough to type a decoupled fetch result. */
type SliceDataValue = AppStatus | null | Artifact[] | Runtime[] | Job[];

function initSlice<T>(data: T): Slice<T> {
  return { data, error: null, updatedAt: null };
}

function notifyDownload(job: Job) {
  const description = job.error?.slice(0, 280) || job.repo;
  const options = { id: 'download-' + job.id, description };
  if (partiallyDownloaded(job)) toast.error('Partial download', options);
  else if (job.state === 'FAILED') toast.error('Download failed', options);
  else if (job.state === 'CANCELLED') toast('Download cancelled', options);
  else toast.success('Download complete', options);
}

export default function App() {
  const catalog = useCatalogSearch();
  const { confirm: confirmApply, confirmation: applyConfirmation } =
    useConfirmation();
  const { route, hashQuery } = useRoute(),
    page = route[0] === 'activity' ? 'events' : route[0] || 'overview';
  const [slices, setSlices] = useState<Slices>({
      status: initSlice<AppStatus | null>(null),
      models: initSlice<Artifact[]>([]),
      runtimes: initSlice<Runtime[]>([]),
      jobs: initSlice<Job[]>([]),
    }),
    [samples, setSamples] = useState<MetricSample[]>([]),
    [events, setEvents] = useState<OperationEvent[]>([]);
  const [modal, setModal] = useState<ModalState | null>(null),
    [modalError, setModalError] = useState(''),
    [revisionConflict, setRevisionConflict] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [dismissedJobs, setDismissedJobs] = useState<string[]>([]);
  // Per-slice sequence counters guard against stale responses: a refresh that
  // starts after one in-flight discards the older one's result.
  const seq = useRef<Record<SliceKey, number>>({
    status: 0,
    models: 0,
    runtimes: 0,
    jobs: 0,
  });
  const inFlight = useRef<Partial<Record<SliceKey, AbortController>>>({});
  const retries = useRef<Partial<Record<SliceKey, number>>>({});
  const failures = useRef<Partial<Record<SliceKey, number>>>({});
  const started = useRef<Partial<Record<SliceKey, number>>>({});
  const busyJobCount = useRef(0);
  const currentPage = useRef(page);
  useEffect(() => {
    currentPage.current = page;
  }, [page]);
  const fetchSlice = useCallback(async function requestSlice(
    key: SliceKey,
    replace = true,
  ): Promise<void> {
    const current = inFlight.current[key];
    if (current && !replace) return;
    const mySeq = ++seq.current[key];
    started.current[key] = Date.now();
    current?.abort();
    window.clearTimeout(retries.current[key]);
    delete retries.current[key];

    const controller = new AbortController();
    inFlight.current[key] = controller;
    const deadline = window.setTimeout(() => controller.abort(), 8000);
    const spec = ENDPOINTS[key];
    try {
      const value = await readApi(spec.path, spec.decode, undefined, (path) =>
        api(path, undefined, controller.signal),
      );
      if (mySeq !== seq.current[key]) return;
      delete failures.current[key];
      if (key === 'jobs')
        busyJobCount.current = (value as Job[]).filter((job) =>
          BUSY_STATES.includes(job.state),
        ).length;
      setSlices((s) => {
        let payload = value as SliceDataValue;
        if (key === 'status' && value && s.status.data?.host) {
          const fetched = value as AppStatus;
          const previous = s.status.data.host;
          if (
            (previous.ts ?? 0) > (fetched.host.ts ?? 0) ||
            (previous.ts === fetched.host.ts &&
              previous.stale === fetched.host.stale)
          )
            payload = { ...fetched, host: previous };
        }
        if (
          s[key].updatedAt !== null &&
          !s[key].error &&
          JSON.stringify(s[key].data) === JSON.stringify(payload)
        )
          return s;
        return {
          ...s,
          [key]: {
            data: payload,
            error: null,
            updatedAt: Date.now(),
          },
        };
      });
    } catch (e) {
      if (mySeq !== seq.current[key]) return;
      const attempt = Math.min(4, (failures.current[key] || 0) + 1);
      failures.current[key] = attempt;
      retries.current[key] = window.setTimeout(
        () => {
          delete retries.current[key];
          void requestSlice(key, false);
        },
        Math.min(5000, 500 * 2 ** (attempt - 1)),
      );
      setSlices((s) => ({
        ...s,
        [key]: { ...s[key], error: message(e) },
      }));
    } finally {
      window.clearTimeout(deadline);
      if (inFlight.current[key] === controller) delete inFlight.current[key];
    }
  }, []);
  const refresh = useCallback(async (): Promise<void> => {
    await Promise.all(SLICE_KEYS.map((key) => fetchSlice(key)));
  }, [fetchSlice]);
  useEffect(() => {
    const due = (key: SliceKey, interval: number) => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - (started.current[key] ?? 0) < interval) return;
      if (retries.current[key] === undefined) void fetchSlice(key, false);
    };
    // Operational readings are cheap and time-sensitive. The large inventory
    // payloads only need a slower fallback; writes and job completions refresh
    // the affected slices immediately.
    const poll = () => {
      due('status', 1800);
      due(
        'jobs',
        busyJobCount.current || currentPage.current === 'events' ? 1800 : 9000,
      );
      due('models', 29000);
      due('runtimes', 29000);
    };
    const wake = () => {
      if (document.visibilityState === 'hidden') return;
      void fetchSlice('status', false);
      void fetchSlice('jobs', false);
      if (currentPage.current === 'models') void fetchSlice('models', false);
      if (currentPage.current === 'engines') void fetchSlice('runtimes', false);
    };
    void fetchSlice('status', false);
    const warm = window.setTimeout(poll, 400);
    const timer = window.setInterval(poll, 1000);
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    document.addEventListener('visibilitychange', wake);
    const sequences = seq.current;
    const controllers = inFlight.current;
    const retryIds = retries.current;
    const failureCounts = failures.current;
    const stream = new EventSource('/api/events/stream?recent=true');
    stream.onopen = () => due('status', 1800);
    stream.addEventListener('telemetry', (e) => {
      try {
        const value: unknown = JSON.parse((e as MessageEvent<string>).data);
        const host = contracts.host(value);
        setSlices((s) => {
          if (!s.status.data) return s;
          const previous = s.status.data.host;
          if (
            (previous.ts ?? 0) > (host.ts ?? 0) ||
            (previous.ts === host.ts && previous.stale === host.stale)
          )
            return s;
          return {
            ...s,
            status: { ...s.status, data: { ...s.status.data, host } },
          };
        });
        if (currentPage.current === 'hardware')
          setSamples((s) =>
            s.at(-1)?.ts === host.ts
              ? s
              : [...s.filter((old) => old.ts !== host.ts), host]
                  .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
                  .slice(-500),
          );
      } catch {
        // Malformed telemetry: the next sample recovers; never mask registry data.
      }
    });
    const seen = new Set<number>();
    let batch: OperationEvent[] = [];
    let frame = 0;
    stream.addEventListener('operation', (e) => {
      let event: OperationEvent;
      try {
        const value: unknown = JSON.parse((e as MessageEvent<string>).data);
        event = contracts.operationEvent(value);
      } catch {
        return;
      }
      if (seen.has(event.seq)) return;
      seen.add(event.seq);
      if (seen.size > 600) seen.delete(seen.values().next().value!);
      batch.push(event);
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          const next = batch.reverse();
          batch = [];
          setEvents((s) => [...next, ...s].slice(0, 200));
          if (
            next.some(
              (event) => event.kind === 'state' || event.kind === 'deployment',
            )
          )
            due('status', 500);
          if (next.some((event) => event.kind === 'job')) due('jobs', 500);
        });
    });
    return () => {
      clearTimeout(warm);
      clearInterval(timer);
      cancelAnimationFrame(frame);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      document.removeEventListener('visibilitychange', wake);
      for (const key of SLICE_KEYS) {
        sequences[key]++;
        controllers[key]?.abort();
        delete controllers[key];
        window.clearTimeout(retryIds[key]);
        delete retryIds[key];
        delete failureCounts[key];
      }
      stream.close();
    };
  }, [fetchSlice]);
  useEffect(() => {
    if (page === 'models')
      void fetchSlice(route[1] === 'downloads' ? 'jobs' : 'models', false);
    if (page === 'engines') {
      void fetchSlice('runtimes', false);
      void fetchSlice('jobs', false);
    }
    if (page === 'events') void fetchSlice('jobs', false);
    if (page === 'deployments' && route[2] === 'events') {
      void fetchSlice('models', false);
      void fetchSlice('jobs', false);
    }
    if (page === 'deployments' && route[2] === 'configuration') {
      void fetchSlice('models', false);
      void fetchSlice('runtimes', false);
    }
  }, [fetchSlice, page, route]);
  useEffect(() => {
    setQuery('');
    document.title =
      (navigation.find((n) => n.id === page)?.label || 'Menagerie') +
      ' · Menagerie';
  }, [page]);
  useEffect(() => {
    if (notice) {
      toast.success(notice);
      setNotice('');
    }
  }, [notice]);
  const modalOrigin = useRef<HTMLElement | null>(null);
  const open = (value: ModalState | null) => {
    if (value && !modal && document.activeElement instanceof HTMLElement)
      modalOrigin.current = document.activeElement;
    setModalError('');
    setRevisionConflict(false);
    setModal(value);
  };
  const close = () => {
    if (!busy) open(null);
  };
  useEffect(() => {
    if (modal || !modalOrigin.current) return;
    const target = modalOrigin.current;
    modalOrigin.current = null;
    const frame = requestAnimationFrame(() => {
      if (target.isConnected && document.activeElement === document.body)
        target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [modal]);
  // Refresh a subset of the registry slices. A missing set is a full refresh
  // (used by the global "Retry"); the 5 s polling fallback covers the rest.
  const refreshSlices = useCallback(
    async (invalidates?: SliceKey[]): Promise<void> => {
      await Promise.all(
        (invalidates ?? SLICE_KEYS).map((key) => fetchSlice(key)),
      );
    },
    [fetchSlice],
  );
  const refreshUpdateStatus = useCallback(() => {
    void refreshSlices(['status']);
  }, [refreshSlices]);
  const completed = (text = '', invalidates?: SliceKey[]) => {
    open(null);
    if (text) setNotice(text);
    void refreshSlices(invalidates);
  };
  async function perform<T>(
    action: () => Promise<T>,
    text = '',
    dismiss = true,
    invalidates?: SliceKey[],
    suppressError?: (detail: string) => boolean,
  ): Promise<T | null> {
    setBusy(true);
    setModalError('');
    try {
      const result = await action();
      if (dismiss) completed(text, invalidates);
      else {
        if (text) setNotice(text);
        void refreshSlices(invalidates);
      }
      return result;
    } catch (e) {
      const detail = message(e);
      if (suppressError && suppressError(detail)) return null;
      setModalError(detail);
      return null;
    } finally {
      setBusy(false);
    }
  }
  const status = slices.status.data,
    deployments = status?.deployments ?? [],
    jobs = slices.jobs.data,
    host: HostSnapshot = status?.host || { gpus: [] };
  const serving: ServingDeployment[] =
    status?.serving_deployments ||
    deployments.map((d) => ({
      ...d,
      multi_model: false,
      members: [d],
      member_ids: [d.id],
      inflight: status?.deployments.find((m) => m.id === d.id)?.inflight || 0,
    }));
  const configured = deployments.map((d) => ({
    ...d,
    multi_model: false as const,
    members: [d],
    member_ids: [d.id],
  }));
  const pools = serving.filter((d): d is DeploymentSet => d.multi_model);
  const enabledModels = deployments.filter((d) => d.enabled);
  const disabledModels = deployments.filter((d) => !d.enabled);
  const modelStates = deployments.map((model) =>
    deploymentPresentation(model, runtimeOwner(model, pools)),
  );
  const modelCounts = {
    listed: modelStates.filter((model) => model.published).length,
    loaded: modelStates.filter((model) => model.memory === 'Loaded').length,
  };
  // Load errors stay with the missing data. A failed background read does
  // not unmount a last-good page, discard its draft, or notify the whole app.
  const pageKeys: Record<string, SliceKey[]> = {
    overview: ['status'],
    share: ['status', 'models', 'runtimes'],
    hardware: ['status'],
    models:
      route[1] === 'downloads'
        ? ['jobs']
        : ['repo', 'discover'].includes(route[1])
          ? []
          : ['models'],
    deployments:
      route[2] === 'configuration'
        ? ['status', 'models', 'runtimes']
        : ['status'],
    connections: ['status'],
    events:
      route[1] === 'requests' ||
      hashQuery.type === 'request' ||
      hashQuery.request ||
      hashQuery.origin
        ? []
        : ['jobs'],
    settings: ['status'],
    engines: ['runtimes'],
  };
  const pageName =
    page === 'share'
      ? 'Shared deployment'
      : navigation.find((n) => n.id === page)?.label || 'Workspace';
  const missing = (pageKeys[page] || []).filter(
    (key) => slices[key].updatedAt === null,
  );
  const pagePending = missing.length > 0;
  const pageRecovering = missing.some((key) => slices[key].error);
  const pageStale =
    !pagePending && (pageKeys[page] || []).some((key) => slices[key].error);
  const hardwareStale =
    (page === 'overview' || page === 'hardware') && host.stale;
  const reconnecting = Boolean(
    pageRecovering || pageStale || slices.status.error,
  );
  const syncMessage = pageRecovering
    ? 'Reconnecting automatically'
    : pagePending
      ? 'Loading this view'
      : pageStale
        ? 'Showing last update · reconnecting'
        : reconnecting
          ? 'Reconnecting automatically'
          : hardwareStale
            ? 'Hardware readings are catching up'
            : status?.version
              ? `Connected to server (${status.version})`
              : 'Connecting to server…';
  const syncTone =
    reconnecting || hardwareStale
      ? 'caution'
      : pagePending
        ? undefined
        : 'online';
  const data: Registry = {
    models: slices.models.data,
    runtimes: slices.runtimes.data,
    deployments,
    jobs,
    host: status?.host ? [status.host] : [],
    ...(status?.serving_deployments ? { serving } : {}),
  };
  function edit<K extends keyof import('./types').EditableSourceMap>(
    kind: K,
    row?: import('./types').EditableSourceMap[K],
    clone?: boolean,
  ): void;
  function edit(
    kind: keyof import('./types').EditableSourceMap,
    row?: EditableSource,
    clone = false,
  ) {
    if (kind === 'deployment_sets') {
      const group = row ? contracts.servingDeployment(row) : undefined;
      if (group && !group.multi_model)
        throw new Error('Expected a multi-model deployment.');
      open({
        type: 'deployment-set',
        row: group,
      });
      return;
    }
    let editor: import('./types').EditorState;
    if (kind === 'runtimes') {
      editor = {
        kind,
        value: editable(kind, row ? contracts.runtime(row) : undefined, clone),
      };
    } else {
      const value = editable(
        kind,
        row ? contracts.deployment(row) : undefined,
        clone,
      );
      if (clone) {
        const ports = new Set(deployments.map((d) => d.port));
        const port = Array.from({ length: 50000 }, (_, i) => 8120 + i).find(
          (p) => !ports.has(p),
        );
        if (port === undefined)
          throw new Error('No free private port is available.');
        value.port = port;
        value.enabled = false;
      }
      editor = { kind, value };
    }
    open({
      type: 'edit',
      ...editor,
      memberOnly:
        row && 'member_only' in row ? Boolean(row.member_only) : undefined,
      expected:
        clone ||
        !row ||
        !('revision' in row) ||
        typeof row.revision !== 'number'
          ? undefined
          : row.revision,
    });
  }
  const inspect = (title: string, value: unknown) =>
    open({ type: 'inspect', title, value });
  const actions = {
    edit,
    inspect,
    load: (
      kind: import('./types').LaunchKind,
      row: import('./types').LaunchTarget,
    ) =>
      open({
        type: 'launch',
        kind:
          kind === 'serving-deployments' && !data.serving
            ? 'deployments'
            : kind,
        row,
      }),
    stop: (
      kind: import('./types').LaunchKind,
      row: import('./types').LaunchTarget,
    ) =>
      open({
        type: 'stop',
        kind:
          kind === 'serving-deployments' && !data.serving
            ? 'deployments'
            : kind,
        row,
      }),
    unloadModel: (row: import('./types').Deployment) =>
      void api(`/api/deployments/${row.id}/unload-model`, {}).then(
        () => {
          setNotice('Model unload queued');
          void refreshSlices(['status', 'jobs']);
        },
        (error: unknown) => setNotice(message(error)),
      ),
    enable: (row: import('./types').LaunchTarget, enabled: boolean) =>
      open({ type: 'enable', row, enabled }),
  };
  const [suspendedWizard, setSuspendedWizard] = useState<{
    type: 'wizard';
    modelId?: string;
    poolId?: string;
  } | null>(null);
  const [engineDetour, setEngineDetour] = useState<{
    returnTo: string;
    recipeId?: string;
    target?: 'model';
  } | null>(null);
  const resumePool = useCallback(() => {
    if (!engineDetour) return;
    go(engineDetour.returnTo);
    setModalError('');
    setModal(
      engineDetour.target === 'model' && suspendedWizard
        ? suspendedWizard
        : { type: 'pool-wizard' },
    );
    if (engineDetour.target === 'model') {
      setSuspendedWizard(null);
      void refreshSlices(['runtimes', 'status']);
    }
    setEngineDetour(null);
  }, [engineDetour, refreshSlices, suspendedWizard]);
  useEffect(() => {
    if (
      engineDetour?.recipeId &&
      slices.runtimes.data.some(
        (runtime) => runtime.managed?.recipe_id === engineDetour.recipeId,
      )
    ) {
      resumePool();
      setNotice('Engine installed. Continue setup.');
    }
  }, [engineDetour, slices.runtimes.data, resumePool]);
  const [deploymentWorkspace, setDeploymentWorkspace] = useState(false);
  const newDeployment = (modelId?: string, poolId?: string) => {
    if (slices.models.updatedAt === null) void fetchSlice('models', false);
    if (slices.runtimes.updatedAt === null) void fetchSlice('runtimes', false);
    setDeploymentWorkspace(false);
    open({ type: 'wizard', modelId, poolId });
  };
  const stopOwner =
    modal?.type === 'stop' && 'artifact_id' in modal.row
      ? runtimeOwner(modal.row, pools)
      : undefined;
  const stoppingModels =
    modal?.type === 'stop'
      ? stopOwner
        ? deployments.filter((row) => stopOwner.member_ids.includes(row.id))
        : 'members' in modal.row
          ? modal.row.members
          : [modal.row]
      : [];
  const newPool = () => open({ type: 'pool-wizard' });
  const compareRoute = page === 'deployments' && route[1] === 'compare';
  const depView = route[1] === 'disabled' ? 'inactive' : route[1] || 'enabled',
    detail =
      page === 'deployments' &&
      !compareRoute &&
      !['enabled', 'inactive'].includes(depView);
  const selected = detail
    ? configured.find((d) => d.id === depView) ||
      serving.find((d) => d.id === depView)
    : undefined;
  const modelTab =
    route[1] === 'discover'
      ? 'Discover'
      : route[1] === 'downloads'
        ? 'Downloads'
        : 'Installed';
  // Addressable repository page: /models/repo/<repo>[?revision=&returnTo=]
  const repoRoute = page === 'models' && route[1] === 'repo',
    repo = repoRoute ? route.slice(2).join('/') : '',
    repoRevision = repoRoute ? hashQuery.revision || '' : '',
    repoReturnTo = repoRoute ? hashQuery.returnTo || 'models' : 'models';
  const onRepoJobFinished = useCallback(
    (_repo: string) => {
      void refreshSlices(['jobs', 'models']);
    },
    [refreshSlices],
  );
  const connect = (modelAlias?: string) =>
    go(
      'connections' +
        (modelAlias ? '?model=' + encodeURIComponent(modelAlias) : ''),
    );
  const eventsType =
    route[0] === 'activity' && route[1] === 'requests'
      ? 'request'
      : hashQuery.type;
  const settingsTab = [
    'host',
    'storage',
    'history',
    'recovery',
    'updates',
  ].includes(route[1])
    ? titleCase(route[1])
    : 'Host';
  const busyJobs = jobs.filter((j) => BUSY_STATES.includes(j.state));
  const toastJobs = busyJobs.filter((job) => !dismissedJobs.includes(job.id));
  useEffect(() => {
    if (route[0] === 'activity' && route[1] === 'sessions')
      go('settings/history/runs');
    if (page === 'deployments' && route[2] === 'policy')
      go(`deployments/${route[1]}/configuration`);
  }, [page, route]);

  const finishedJobs = useRef<Record<string, string>>({});
  const seenDownloadJobs = useRef<Set<string> | null>(null);
  const acceptedDownloads = useRef(new Set<string>());
  const announcedDownloads = useRef(new Set<string>());
  function onDownloadAccepted(job: Job) {
    if (announcedDownloads.current.has(job.id)) return;
    if (['FAILED', 'SUCCEEDED', 'CANCELLED'].includes(job.state)) {
      notifyDownload(job);
      announcedDownloads.current.add(job.id);
    } else acceptedDownloads.current.add(job.id);
  }
  useEffect(() => {
    const current: Record<string, string> = {};
    const affected: SliceKey[] = [];
    const seen = seenDownloadJobs.current;
    if (!seen && slices.jobs.updatedAt !== null)
      seenDownloadJobs.current = new Set(jobs.map((job) => job.id));
    for (const job of jobs) {
      current[job.id] = job.state;
      const prev = finishedJobs.current[job.id];
      if (
        !announcedDownloads.current.has(job.id) &&
        (job.operation === 'download' || job.operation === 'download_files') &&
        ['FAILED', 'SUCCEEDED', 'CANCELLED'].includes(job.state) &&
        (acceptedDownloads.current.has(job.id) ||
          (seen && !seen.has(job.id)) ||
          (prev !== undefined && BUSY_STATES.includes(prev)))
      ) {
        notifyDownload(job);
        announcedDownloads.current.add(job.id);
        acceptedDownloads.current.delete(job.id);
      }
      seen?.add(job.id);
      if (
        prev !== undefined &&
        BUSY_STATES.includes(prev) &&
        !BUSY_STATES.includes(job.state)
      ) {
        affected.push(...completedJobSlices(job));
      }
    }
    for (const [id, state] of Object.entries(finishedJobs.current)) {
      if (BUSY_STATES.includes(state) && !(id in current)) {
        affected.push(...SLICE_KEYS);
      }
    }
    const unique = [...new Set(affected)];
    if (unique.length) void refreshSlices(unique);
    finishedJobs.current = current;
  }, [jobs, refreshSlices, slices.jobs.updatedAt]);
  const partialOffloadSupported =
    data.runtimes.some(
      (runtime) =>
        runtime.engine === 'llama.cpp' &&
        !!runtime.capabilities?.schema?.['gpu-layers'] &&
        !runtime.capabilities.schema['gpu-layers'].cpu_only,
    ) || undefined;
  return (
    <SidebarProvider>
      {applyConfirmation}
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>
      <Sidebar>
        <SidebarHeader>
          <a className="brand" href="#/overview">
            <img src={brandLogo} width="32" height="32" alt="" />
            <span>menagerie</span>
          </a>
        </SidebarHeader>
        <SidebarContent>
          <MainNavigation page={page} busyCount={busyJobs.length} />
        </SidebarContent>
        <SidebarFooter>
          <AppUpdateFooter status={status} />
          <div className="connection" role="status" aria-label="Data freshness">
            <i aria-hidden="true" className={syncTone} />
            <span className="truncate" title={syncMessage}>
              {syncMessage}
            </span>
          </div>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset id="main" tabIndex={-1} className="outline-none">
        <div className="flex items-center gap-2 border-b p-3 md:hidden">
          <SidebarTrigger />
          <a className="brand" href="#/overview">
            <img src={brandLogo} width="24" height="24" alt="" />
            <span>menagerie</span>
          </a>
        </div>
        <div className="mx-auto w-full max-w-[1600px] min-w-0 p-4 pb-20 sm:p-6 lg:p-10">
          {modal?.type === 'wizard' &&
            (slices.models.updatedAt === null ||
              slices.runtimes.updatedAt === null) && (
              <div role="status" className="mb-4 text-sm text-muted-foreground">
                {slices.models.error || slices.runtimes.error
                  ? 'Waiting for deployment inventory · retrying automatically'
                  : 'Loading models and engines for deployment…'}
              </div>
            )}
          {(modal?.type === 'wizard' || suspendedWizard) &&
            slices.models.updatedAt !== null &&
            slices.runtimes.updatedAt !== null && (
              <DeploymentWizard
                data={data}
                workspace={deploymentWorkspace}
                openWorkspace={() => setDeploymentWorkspace(true)}
                modelId={
                  modal?.type === 'wizard'
                    ? modal.modelId
                    : suspendedWizard?.modelId
                }
                poolId={
                  modal?.type === 'wizard'
                    ? modal.poolId
                    : suspendedWizard?.poolId
                }
                suspended={modal?.type !== 'wizard'}
                close={() => {
                  setSuspendedWizard(null);
                  close();
                }}
                acquireModel={() => {
                  if (modal?.type === 'wizard') setSuspendedWizard(modal);
                  close();
                  go('models/discover');
                }}
                installEngine={() => {
                  if (modal?.type === 'wizard') setSuspendedWizard(modal);
                  setEngineDetour({
                    returnTo: window.location.hash.slice(2) || 'deployments',
                    target: 'model',
                  });
                  close();
                  go('engines/discover');
                }}
                created={(row) => {
                  setSuspendedWizard(null);
                  completed(
                    'Deployment created',
                    affectedSlices('deployments'),
                  );
                  go('deployments/' + row.id);
                }}
              />
            )}
          {!(modal?.type === 'wizard' && deploymentWorkspace) && (
            <>
              {!detail &&
                page !== 'share' &&
                !(
                  page === 'models' &&
                  (route[1] === 'repo' ||
                    (route[1] === 'installed' && route[2]))
                ) && (
                  <div className="page-head">
                    <h1>
                      {navigation.find((n) => n.id === page)?.label ||
                        'Page not found'}
                    </h1>
                    <div className="actions">
                      {page === 'deployments' && !compareRoute && (
                        <>
                          <a
                            className={buttonVariants({ variant: 'outline' })}
                            href="#/deployments/compare"
                          >
                            Compare models
                          </a>
                          <Button
                            variant="default"
                            type="button"
                            onClick={() => newDeployment()}
                          >
                            <Plus data-icon="inline-start" />
                            Deploy model
                          </Button>
                        </>
                      )}
                      {engineDetour && (
                        <Button
                          variant="outline"
                          type="button"
                          onClick={resumePool}
                        >
                          {engineDetour.target === 'model'
                            ? 'Return to deployment'
                            : 'Return to pool setup'}
                        </Button>
                      )}
                      {suspendedWizard &&
                        !engineDetour &&
                        modal?.type !== 'wizard' && (
                          <Button
                            variant="outline"
                            onClick={() => open(suspendedWizard)}
                          >
                            Return to deployment
                          </Button>
                        )}
                    </div>
                  </div>
                )}
              {pagePending ? (
                <div
                  role="status"
                  aria-label={`Loading ${pageName}`}
                  className="flex flex-col gap-5"
                >
                  {pageRecovering && (
                    <p className="muted">
                      Couldn’t load {pageName.toLowerCase()} yet. Retrying
                      automatically.
                    </p>
                  )}
                  <Skeleton className="h-28 w-full" />
                  <Skeleton className="h-72 w-full" />
                  <span className="sr-only">Loading {pageName}…</span>
                </div>
              ) : (
                <>
                  {host.pressure && (
                    <Alert variant="destructive" className="mb-5" role="alert">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-3 whitespace-pre-line">
                        Low memory headroom. Review running deployments.
                      </AlertDescription>
                    </Alert>
                  )}
                  {page === 'share' && (
                    <SharedDeploymentPage
                      payload={hashQuery.deployment || ''}
                      data={data}
                      host={host}
                      onQueued={(row) => {
                        completed(
                          row.state === 'SUCCEEDED'
                            ? 'Deployment already imported'
                            : 'Import queued',
                          ['jobs', 'status'],
                        );
                        go(
                          row.state === 'SUCCEEDED' && row.deployment_id
                            ? 'deployments/' + row.deployment_id
                            : eventsPath(),
                        );
                      }}
                    />
                  )}
                  {page === 'overview' && (
                    <>
                      {status && (
                        <OverviewLive
                          status={status}
                          metricsDelayed={Boolean(slices.status.error)}
                        />
                      )}
                      <AppUpdateOverview status={status} />
                      <ModelHome
                        deployments={deployments}
                        pools={pools}
                        pendingDownload={pendingFirstDownload(jobs)}
                        installed={
                          slices.models.updatedAt === null ||
                          slices.jobs.updatedAt === null
                            ? null
                            : data.models.some(
                                (m) => !m.storage_missing?.length,
                              )
                        }
                        actions={actions}
                        connect={connect}

                        discover={() => go('models/discover')}
                        deploy={() => newDeployment()}
                      />
                      <div className="mt-6">
                        <div className="section-heading">
                          <h2>Activity</h2>
                          <a href={'#/' + eventsPath()}>
                            View all <ArrowUpRight size={14} />
                          </a>
                        </div>
                        <ActivityFeed
                          events={events}
                          jobs={jobs}
                          limit={4}
                          deployments={deployments}
                          includeRequests
                          refresh={() => void refreshSlices(['jobs'])}
                        />
                      </div>
                    </>
                  )}
                  {page === 'hardware' && (
                    <>
                      <p className="muted mb-5">
                        See what is using your machine, including processes
                        outside Menagerie.
                      </p>
                      <div className="stats">
                        {(host.gpus || []).map((g, index: number) => (
                          <Card
                            className="mb-5 min-w-0 gap-0 p-5 flex flex-col gap-3"
                            key={g.index ?? index}
                          >
                            <CardHeader className="p-0 pb-3">
                              <CardDescription>
                                {host.gpus?.length && host.gpus.length > 1
                                  ? `GPU ${g.index ?? index} memory`
                                  : 'GPU memory'}
                              </CardDescription>
                            </CardHeader>
                            <CardContent className="flex flex-col gap-3 p-0">
                              <strong>
                                {memory(g.used_mib)}{' '}
                                <small>/ {memory(g.total_mib)}</small>
                              </strong>
                              {g.used_mib != null &&
                                g.total_mib != null &&
                                g.total_mib > 0 && (
                                  <meter
                                    aria-label={
                                      'GPU ' +
                                      (g.index ?? index) +
                                      ' memory used'
                                    }
                                    value={g.used_mib || 0}
                                    max={g.total_mib || 1}
                                  />
                                )}
                            </CardContent>
                          </Card>
                        ))}
                        <Card className="mb-5 min-w-0 gap-0 p-5 flex flex-col gap-3">
                          <CardHeader className="p-0 pb-3">
                            <CardDescription>System RAM</CardDescription>
                          </CardHeader>
                          <CardContent className="flex flex-col gap-3 p-0">
                            <strong>
                              {typeof host.ram_total_mib === 'number' &&
                              typeof host.ram_available_mib === 'number'
                                ? memory(
                                    host.ram_total_mib - host.ram_available_mib,
                                  )
                                : 'Unavailable'}
                            </strong>
                            <small>
                              {memory(host.ram_available_mib)} available
                            </small>
                          </CardContent>
                        </Card>
                      </div>
                      <LiveResources
                        host={host}
                        deployments={deployments}
                        settings={status?.settings || {}}
                      />
                      <ProcessResources
                        host={host}
                        deployments={data.deployments || []}
                      />
                      <TelemetrySeries
                        temperatureLimit={status?.settings.temperature_limit}
                        samples={host.ts ? [...samples, host] : samples}
                        deployments={data.deployments || []}
                        interval={status?.settings.sample_seconds || 2}
                      />
                    </>
                  )}
                  {page === 'models' && route[1] === 'repo' && (
                    <RepositoryPage
                      key={repo}
                      repo={repo}
                      revision={repoRevision}
                      returnTo={repoReturnTo}
                      host={host}
                      settings={status?.settings}
                      partialOffloadSupported={partialOffloadSupported}
                      jobs={jobs}
                      initialSection={
                        hashQuery.view === 'about' ? 'About' : 'Files'
                      }
                      installed={data.models
                        .filter(
                          (m) =>
                            m.repo === repo &&
                            (!repoRevision ||
                              m.source_revision === repoRevision),
                        )
                        .map(({ id, name }) => ({ id, name }))}
                      onJobFinished={onRepoJobFinished}
                      onDownloadAccepted={onDownloadAccepted}
                    />
                  )}
                  {page === 'models' && route[1] !== 'repo' && (
                    <>
                      {!(route[1] === 'installed' && route[2]) && (
                        <Tabs
                          items={['Installed', 'Discover', 'Downloads']}
                          value={modelTab}
                          onChange={(t) => go('models/' + t.toLowerCase())}
                        />
                      )}
                      {modelTab === 'Installed' ? (
                        <ModelLibrary
                          selectedId={route[2]}
                          data={data}
                          host={host}
                          fitOptions={{
                            gpuHeadroomMiB: status?.settings.gpu_headroom_mib,
                            ramHeadroomMiB: status?.settings.ram_headroom_mib,
                            sampleSeconds: status?.settings.sample_seconds,
                            partialOffloadSupported,
                          }}
                          query={query}
                          setQuery={setQuery}
                          create={newDeployment}
                          inspect={(title, value) =>
                            open({ type: 'model', title, value })
                          }

                          discover={() => go('models/discover')}
                          removed={() =>
                            void refreshSlices(['models', 'status'])
                          }
                        />
                      ) : modelTab === 'Downloads' ? (
                        <Downloads
                          jobs={jobs}
                          models={data.models}
                          deployments={data.deployments}
                          deploy={newDeployment}
                          discover={() => go('models/discover')}
                          refresh={() => void refreshSlices(['jobs'])}
                          retry={async (id) => {
                            await api(
                              `/api/downloads/${encodeURIComponent(id)}/retry`,
                              {},
                            );
                            await refreshSlices(['jobs']);
                          }}
                        />
                      ) : (
                        <ModelCatalog
                          host={host}
                          settings={status?.settings}
                          partialOffloadSupported={partialOffloadSupported}
                          api={api}
                          catalog={catalog}
                          queued={() => {
                            void refreshSlices(['jobs']);
                            toast.success('Download queued', {
                              action: {
                                label: 'View downloads',
                                onClick: () => go('models/downloads'),
                              },
                            });
                          }}
                        />
                      )}
                    </>
                  )}
                  {page === 'deployments' &&
                    (compareRoute ? (
                      <CompareDeployments deployments={deployments} />
                    ) : detail ? (
                      selected ? (
                        selected.multi_model ? (
                          <MultiDeploymentDetail
                            key={selected.id}
                            d={selected}
                            tab={
                              [
                                'configuration',
                                'policy',
                                'events',
                                'logs',
                              ].includes(route[2])
                                ? titleCase(route[2])
                                : 'Models'
                            }
                            data={data}
                            host={host}
                            metricsDelayed={Boolean(slices.status.error)}
                            actions={actions}
                            events={events}
                            focusedRequest={hashQuery.request}
                            eventFilterType={hashQuery.type}
                            eventFilterOutcome={hashQuery.outcome}
                            saved={() =>
                              void refreshSlices(
                                affectedSlices('deployment_set'),
                              )
                            }
                          />
                        ) : (
                          <DeploymentDetail
                            key={selected.id}
                            d={selected}
                            tab={
                              ['configuration', 'events', 'logs'].includes(
                                route[2],
                              )
                                ? titleCase(route[2])
                                : 'Overview'
                            }
                            data={data}
                            host={host}
                            metricsDelayed={Boolean(slices.status.error)}
                            actions={actions}
                            connect={connect}
                            events={events}
                            focusedRequest={hashQuery.request}
                            eventFilterType={hashQuery.type}
                            eventFilterOutcome={hashQuery.outcome}
                            saved={() =>
                              void refreshSlices(affectedSlices('deployments'))
                            }
                          />
                        )
                      ) : (
                        <Empty title="Deployment not found">
                          <Button
                            nativeButton={false}
                            variant="outline"
                            render={<a href="#/deployments" />}
                          >
                            Back to deployments
                          </Button>
                        </Empty>
                      )
                    ) : (
                      <>
                        {deployments.length > 0 && (
                          <p
                            className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-sm muted"
                            aria-label="Deployment summary"
                          >
                            <span>
                              <strong className="text-foreground">
                                {modelCounts.listed}
                              </strong>{' '}
                              listed for clients
                            </span>
                            <span>
                              <strong className="text-foreground">
                                {modelCounts.loaded}
                              </strong>{' '}
                              loaded in memory
                            </span>
                          </p>
                        )}
                        <Tabs
                          items={[
                            `Enabled (${enabledModels.length})`,
                            `Disabled (${disabledModels.length})`,
                          ]}
                          value={
                            depView === 'inactive'
                              ? `Disabled (${disabledModels.length})`
                              : `Enabled (${enabledModels.length})`
                          }
                          onChange={(t) =>
                            go('deployments/' + t.split(' ')[0].toLowerCase())
                          }
                        />
                        <Input
                          className="search"
                          type="search"
                          aria-label="Search configured models"
                          placeholder="Search models…"
                          value={query}
                          onChange={(e) => setQuery(e.target.value)}
                        />
                        {(depView === 'inactive'
                          ? disabledModels
                          : enabledModels
                        ).filter((model) =>
                          `${model.name} ${model.alias} ${clientModelId(model)}`
                            .toLowerCase()
                            .includes(query.toLowerCase()),
                        ).length ? (
                          <ConfiguredModels
                            rows={(depView === 'inactive'
                              ? disabledModels
                              : enabledModels
                            ).filter((model) =>
                              `${model.name} ${model.alias} ${clientModelId(model)}`
                                .toLowerCase()
                                .includes(query.toLowerCase()),
                            )}
                            pools={pools}
                            status={status}
                            metricsDelayed={Boolean(slices.status.error)}
                            connect={connect}
                            actions={actions}
                          />
                        ) : (
                          <Empty
                            title={
                              query
                                ? 'No matching models'
                                : deployments.length
                                  ? depView === 'inactive'
                                    ? 'No disabled models'
                                    : 'No enabled models'
                                  : 'Set up your first model'
                            }
                          >
                            <Button
                              variant="default"
                              type="button"
                              onClick={() => newDeployment()}
                            >
                              Deploy model
                            </Button>
                          </Empty>
                        )}
                        <details className="mt-5">
                          <summary>Advanced: runtime pools</summary>
                          <p className="muted">
                            Shared engine, device and restart settings.
                            Unloading a pool affects all of its models.
                          </p>
                          <Button
                            variant="outline"
                            type="button"
                            onClick={() => newPool()}
                          >
                            New pool
                          </Button>
                          {pools.map((pool) => (
                            <PoolSection
                              key={pool.id}
                              d={pool}
                              data={data}
                              host={host}
                              actions={actions}
                              changed={(text) => completed(text, ['status'])}
                            />
                          ))}
                        </details>
                      </>
                    ))}
                  {page === 'connections' && (
                    <Connections
                      key={hashQuery.model ?? ''}
                      endpoint={status?.gateway_url ?? ''}
                      deployments={deployments}
                      modelAlias={hashQuery.model}
                    />
                  )}
                  {page === 'events' && (
                    <EventsPage
                      filterType={eventsType}
                      filterOutcome={hashQuery.outcome}
                      request={hashQuery.request}
                      event={hashQuery.event}
                      origin={hashQuery.origin}
                      jobs={jobs}
                      events={events}
                      deployments={deployments}
                      refreshJobs={() => void refreshSlices(['jobs'])}
                    />
                  )}
                  {page === 'engines' && (
                    <EnginesPage
                      data={data}
                      status={status}
                      statusDelayed={Boolean(slices.status.error)}
                      view={
                        route[1] === 'discover'
                          ? 'Discover'
                          : route[1] === 'details'
                            ? 'Details'
                            : 'Installed'
                      }
                      buildId={hashQuery.build}
                      recipeId={hashQuery.recipe}
                      newRuntime={(engineId) =>
                        open({ type: 'pool-wizard', engineId })
                      }
                      edit={actions.edit}
                      inspect={actions.inspect}
                      refresh={() => void refreshSlices(['runtimes'])}
                      engineQueued={(recipeId, receipt) => {
                        // A fast install can finish before the first job poll.
                        // Remember the admitted state so completion refreshes
                        // the engine inventory and resumes the suspended wizard.
                        finishedJobs.current[receipt.id] = receipt.state;
                        setEngineDetour((current) =>
                          current ? { ...current, recipeId } : null,
                        );
                        void refreshSlices(['jobs']);
                      }}
                      install={() => open({ type: 'source' })}
                      pull={() =>
                        open({
                          type: 'edit',
                          kind: 'runtimes',
                          pull: true,
                          value: {
                            ...editable('runtimes'),
                            name: 'vLLM container',
                            engine: 'vllm',
                            execution_kind: 'docker',
                          },
                        })
                      }
                    />
                  )}
                  {page === 'settings' && (
                    <SettingsPage
                      tab={settingsTab}
                      status={status}
                      refreshUpdateStatus={refreshUpdateStatus}
                      savePolicy={async (value) => {
                        await api('/api/settings', value);
                        await refresh();
                      }}
                      purge={() => open({ type: 'purge', days: 7 })}
                      backup={() => open({ type: 'backup' })}
                    />
                  )}
                </>
              )}
            </>
          )}
          {toastJobs.length > 0 && page !== 'events' && (
            <div
              className="operation-notifications"
              aria-label="Operations running"
            >
              {toastJobs.slice(0, 3).map((job) => (
                <div key={job.id} className="operation-indicator">
                  <div className="flex min-w-0 items-center justify-between gap-2">
                    <a
                      className="flex min-w-0 items-center gap-2"
                      href={
                        job.operation === 'download' ||
                        job.operation === 'download_files'
                          ? '#/' + eventsPath({ type: 'download' })
                          : '#/' + eventsPath()
                      }
                    >
                      <strong className="min-w-0 truncate" title={job.name}>
                        {job.name}
                      </strong>
                      <ArrowUpRight
                        size={14}
                        className="shrink-0"
                        aria-hidden
                      />
                    </a>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Dismiss progress notification for ${job.name}`}
                      onClick={() =>
                        setDismissedJobs((ids) => [...ids.slice(-99), job.id])
                      }
                    >
                      <X aria-hidden />
                    </Button>
                  </div>
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <OperationProgress job={job} compact />
                    </div>
                    <DownloadStop
                      job={job}
                      refresh={() => void refreshSlices(['jobs'])}
                    />
                  </div>
                </div>
              ))}
              {toastJobs.length > 3 && (
                <a href={'#/' + eventsPath()} className="operation-indicator">
                  {toastJobs.length - 3} more in Events
                </a>
              )}
            </div>
          )}
        </div>
      </SidebarInset>
      {modal?.type === 'launch' && (
        <LaunchReview
          modal={modal}
          deployments={deployments}
          host={host}
          close={close}
          done={() => completed('', ['status', 'jobs'])}
        />
      )}
      {modal?.type === 'source' && (
        <SourceBuild
          close={close}
          done={() => completed('', ['runtimes', 'jobs'])}
        />
      )}
      {modal?.type === 'deployment-set' && (
        <DeploymentSetEditor
          initial={modal.row}
          data={data}
          close={close}
          saved={(id) => {
            completed('Pool saved', affectedSlices('deployment_set'));
            go(id ? 'deployments/' + id : 'deployments');
          }}
        />
      )}
      {(modal?.type === 'pool-wizard' ||
        (engineDetour && engineDetour.target !== 'model')) && (
        <PoolWizard
          data={data}
          initialEngineId={
            modal?.type === 'pool-wizard' ? modal.engineId : undefined
          }
          suspended={modal?.type !== 'pool-wizard'}
          installEngine={() => {
            setEngineDetour({
              returnTo: window.location.hash.slice(2) || 'deployments',
            });
            close();
            go('engines/discover');
          }}
          close={() => {
            if (suspendedWizard) {
              open(suspendedWizard);
              setSuspendedWizard(null);
            } else close();
          }}
          saved={async (id) => {
            if (suspendedWizard) {
              await refreshSlices(affectedSlices('deployment_set'));
              open({ ...suspendedWizard, poolId: id });
              setSuspendedWizard(null);
              setNotice('Pool created');
            } else {
              const engineId = modal?.type === 'pool-wizard' && modal.engineId;
              completed(
                engineId ? 'Runtime created' : 'Pool created',
                affectedSlices('deployment_set'),
              );
              if (!engineId) go('deployments/' + id);
            }
          }}
        />
      )}
      {modal &&
        ![
          'wizard',
          'launch',
          'source',
          'deployment-set',
          'pool-wizard',
        ].includes(modal.type) && (
          <Dialog
            title={
              modal.type === 'edit'
                ? modal.memberOnly
                  ? 'Edit model'
                  : (modal.value.id ? 'Edit ' : modal.pull ? 'Pull ' : 'New ') +
                    (
                      {
                        runtimes: 'engine',
                        deployments: 'deployment',
                      } as Record<string, string>
                    )[modal.kind]
                : modal.type === 'stop'
                  ? 'Unload ' + modal.row.name + '?'
                  : modal.type === 'enable'
                    ? (modal.enabled ? 'Enable ' : 'Disable ') +
                      modal.row.name +
                      '?'
                    : modal.type === 'delete'
                      ? 'Remove ' + modal.value.name + '?'
                      : modal.type === 'policy'
                        ? 'Host policy'
                        : modal.type === 'purge'
                          ? 'Purge telemetry'
                          : modal.type === 'backup'
                            ? 'Registry backup'
                            : modal.type === 'restore'
                              ? 'Restore configuration?'
                              : ('title' in modal && modal.title) || 'Details'
            }
            close={close}
            busy={busy}
            centered={['delete', 'purge', 'restore'].includes(modal.type)}
            editor={modal.type === 'edit' || modal.type === 'policy'}
            wide={['inspect', 'model', 'edit'].includes(modal.type)}
          >
            {modalError && !(revisionConflict && modal?.type === 'edit') && (
              <Alert variant="destructive" className="mb-5" role="alert">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-3 whitespace-pre-line">
                  {modalError}
                </AlertDescription>
              </Alert>
            )}
            {modal.type === 'edit' && (
              <Editor
                key={modal.kind + (modal.value.id || 'new')}
                initial={modal}
                data={data}
                busy={busy}
                applyActions={modal.kind === 'deployments'}
                memberOnly={modal.memberOnly}
                revisionConflict={revisionConflict}
                onReconciled={(fresh) =>
                  setModal((current) =>
                    current && current.type === 'edit'
                      ? { ...current, expected: fresh.revision }
                      : current,
                  )
                }
                save={(editor, mode = 'apply') =>
                  void perform(
                    async () => {
                      const result = await api(
                        modal.pull
                          ? '/api/runtimes/pull'
                          : '/api/' +
                              (editor.kind === 'deployments'
                                ? 'model-setups'
                                : editor.kind) +
                              (modal.expected
                                ? '?expected=' + modal.expected
                                : ''),
                        editor.value,
                      );
                      if (editor.kind === 'deployments') {
                        const row = contracts.deployment(result);
                        if (row.changes_pending && mode !== 'stage')
                          await applyConfiguration(row.id, mode, confirmApply);
                      }
                      return result;
                    },
                    modal.pull ? 'Image pull queued' : 'Saved',
                    true,
                    affectedSlices(modal.pull ? 'runtimes' : editor.kind),
                    (detail) => {
                      if (modal.pull) return false;
                      if (detail.includes('Revision changed')) {
                        setRevisionConflict(true);
                        return true;
                      }
                      return false;
                    },
                  )
                }
                remove={
                  modal.value.id && !modal.memberOnly
                    ? () => open({ ...modal, type: 'delete' })
                    : undefined
                }
              />
            )}
            {modal.type === 'delete' && (
              <>
                <p>
                  Remove the registry entry? Model files and history will be
                  kept.
                </p>
                <div className="dialog-actions">
                  <Button
                    variant="outline"
                    type="button"
                    onClick={() => open({ ...modal, type: 'edit' })}
                  >
                    Back
                  </Button>
                  <Button
                    variant="destructive"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        () =>
                          api(
                            `/api/registry/${modal.kind}/${modal.value.id}/delete`,
                            {},
                          ),
                        'Entry removed',
                        true,
                        affectedSlices(modal.kind),
                      )
                    }
                  >
                    Remove entry
                  </Button>
                </div>
              </>
            )}
            {modal.type === 'stop' && (
              <>
                <p>
                  {stoppingModels.length > 1
                    ? 'This stops one shared runtime and unloads these models:'
                    : 'This unloads the model and frees its runtime memory.'}
                </p>
                {stoppingModels.length > 1 && (
                  <ul className="list-disc pl-5">
                    {stoppingModels.map((model) => (
                      <li key={model.id}>{model.name}</li>
                    ))}
                  </ul>
                )}
                <p className="muted">
                  Waiting lets active requests finish before caches are
                  discarded.{' '}
                  {stoppingModels.length > 1
                    ? 'Sibling models remain available during the wait so dependent work can finish.'
                    : 'New requests are paused during the wait.'}
                </p>
                {(stopOwner || modal.row).residency === 'on-demand' && (
                  <p className="muted">
                    Client settings do not change. Enabled on-demand models can
                    load again on the next request.
                  </p>
                )}
                <div className="dialog-actions">
                  <Button
                    variant="outline"
                    type="button"
                    disabled={busy}
                    onClick={close}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant="destructive"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        () =>
                          api(`/api/${modal.kind}/${modal.row.id}/stop`, {
                            cancel_requests: true,
                          }),
                        'Cancelling requests and unloading',
                        true,
                        ['status'],
                      )
                    }
                  >
                    Cancel requests and unload
                  </Button>
                  <Button
                    variant="destructive"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        () =>
                          api(`/api/${modal.kind}/${modal.row.id}/stop`, {}),
                        'Unload queued',
                        true,
                        ['status'],
                      )
                    }
                  >
                    Unload
                  </Button>
                </div>
              </>
            )}
            {modal.type === 'enable' && (
              <>
                <p>
                  {'multi_model' in modal.row && modal.row.multi_model
                    ? modal.enabled
                      ? 'Restore client access for enabled models in this runtime. Nothing loads immediately.'
                      : 'Remove all models in this runtime from client discovery. This does not unload the runtime.'
                    : modal.enabled
                      ? 'Allow clients to use this model when its runtime and loading policy permit. Nothing loads immediately.'
                      : 'Remove only this model from client discovery. Its settings and current memory allocation stay unchanged.'}
                </p>
                <div className="dialog-actions">
                  <Button variant="outline" type="button" onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    variant="default"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        () =>
                          api(
                            `/api/${'multi_model' in modal.row && modal.row.multi_model ? 'serving-deployments' : 'deployments'}/${modal.row.id}/enabled`,
                            { enabled: modal.enabled },
                          ),
                        modal.enabled
                          ? 'Deployment enabled'
                          : 'Deployment disabled',
                        true,
                        ['status'],
                      )
                    }
                  >
                    {modal.enabled ? 'Enable' : 'Disable'}
                  </Button>
                </div>
              </>
            )}
            {modal.type === 'inspect' && (
              <StructuredDetails value={modal.value} />
            )}
            {modal.type === 'model' && (
              <>
                <dl className="properties">
                  {[
                    ['Format', modal.value.format],
                    ['Architecture', modal.value.architecture],
                    [
                      'Size (GiB)',
                      number(
                        typeof modal.value.size_bytes === 'number'
                          ? modal.value.size_bytes / 1024 ** 3
                          : undefined,
                      ),
                    ],
                    ['Source', modal.value.source],
                    [
                      'Checksum',
                      modal.value.sha256 ? 'Verified' : 'Not verified',
                    ],
                  ].map(([label, value]) => (
                    <div className="property-pair" key={label}>
                      <dt>{label}</dt>
                      <dd>{value || '—'}</dd>
                    </div>
                  ))}
                </dl>
                <details>
                  <summary>Provenance</summary>
                  <Json value={modal.value} />
                </details>
                <div className="dialog-actions">
                  <Button
                    variant="default"
                    type="button"
                    onClick={() => newDeployment(modal.value.id)}
                  >
                    Deploy model
                  </Button>
                </div>
              </>
            )}
            {modal.type === 'policy' && status && (
              <PolicyEditor
                initial={status.settings}
                busy={busy}
                save={(value) =>
                  void perform(
                    () => api('/api/settings', value),
                    'Policy saved',
                    true,
                    ['status'],
                  )
                }
                purge={() => open({ type: 'purge', days: 7 })}
              />
            )}
            {modal.type === 'purge' && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void perform(
                    () =>
                      api('/api/history/purge', {
                        older_than_days: modal.days,
                        confirm: true,
                      }),
                    'Telemetry purged',
                  );
                }}
              >
                <Field label="Remove telemetry older than (days)">
                  <Input
                    type="number"
                    required
                    min={1}
                    max={365}
                    value={modal.days}
                    onChange={(e) =>
                      setModal({ ...modal, days: Number(e.target.value) })
                    }
                  />
                </Field>
                <p>
                  Configuration, sessions, model files, and operational events
                  will be kept.
                </p>
                <div className="dialog-actions">
                  <Button variant="destructive" type="submit" disabled={busy}>
                    Purge telemetry
                  </Button>
                </div>
              </form>
            )}
            {modal.type === 'backup' && (
              <>
                <p>
                  Back up the registry, including configuration and history.
                  Model files are not included.
                </p>
                {modal.path ? (
                  <p className="path" role="status">
                    Saved to {modal.path}
                  </p>
                ) : (
                  <div className="dialog-actions">
                    <Button
                      variant="default"
                      type="button"
                      disabled={busy}
                      onClick={async () => {
                        const result = await perform(
                          () => readApi('/api/backup', contracts.backup, {}),
                          '',
                          false,
                        );
                        if (result) setModal({ ...modal, path: result.path });
                      }}
                    >
                      Create backup
                    </Button>
                  </div>
                )}
              </>
            )}
            {modal.type === 'restore' && (
              <>
                <p>{modal.text}</p>
                <div className="dialog-actions">
                  <Button
                    variant="default"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(() => api(modal.path, {}), modal.text)
                    }
                  >
                    Restore
                  </Button>
                </div>
              </>
            )}
          </Dialog>
        )}
    </SidebarProvider>
  );
}

function StructuredDetails({ value }: { value: unknown }) {
  if (Array.isArray(value)) {
    const rows: unknown[] = value;
    return (
      <>
        {rows.map((v, i) => (
          <section className="comparison-section" key={i}>
            <h3>
              {v && typeof v === 'object'
                ? String(
                    ('deployment' in v && v.deployment) ||
                      ('name' in v && v.name) ||
                      `Record ${i + 1}`,
                  )
                : `Record ${i + 1}`}
            </h3>
            <StructuredDetails value={v} />
          </section>
        ))}
      </>
    );
  }
  if (!value || typeof value !== 'object') return <p>{String(value ?? '—')}</p>;
  return (
    <>
      <dl className="properties">
        {Object.entries(value)
          .filter(([, v]) => v === null || typeof v !== 'object')
          .map(([k, v]) => (
            <div className="property-pair" key={k}>
              <dt>{k.replaceAll('_', ' ')}</dt>
              <dd>
                {typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v ?? '—')}
              </dd>
            </div>
          ))}
      </dl>
      {Object.entries(value)
        .filter(([, v]) => v && typeof v === 'object')
        .map(([k, v]) => (
          <details key={k}>
            <summary>{k.replaceAll('_', ' ')}</summary>
            <StructuredDetails value={v} />
          </details>
        ))}
    </>
  );
}
