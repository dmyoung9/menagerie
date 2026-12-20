import type {
  Deployment,
  HistoryRequest,
  Job,
  OperationEvent,
} from '../types/index.ts';
import { requestOutcome } from './request-timeline.ts';
import { eventsPath } from '../navigation.ts';
import { downloadHasFailedFiles } from './model-downloads.ts';

export type ActivityEntry = {
  id: string;
  ts: number;
  title: string;
  action?: string;
  subject?: string;
  state: string;
  steps: OperationEvent[];
  links: { label: string; href: string }[];
  detail?: string;
  job?: Job;
  request?: true;
  requestId?: string;
  omitted?: true;
  originLookupSeq?: number;
  serverLifecycle?: 'started' | 'stopped' | 'restart' | 'unexpected-restart';
};
const text = (v: unknown) => (typeof v === 'string' ? v : '');
type EventEmphasis = Pick<ActivityEntry, 'action' | 'subject'>;
const emphasize = (action: string, subject: string): EventEmphasis =>
  subject ? { action, subject } : {};

function jobEmphasis(
  title: string,
  operation: string,
  deployment: string,
): EventEmphasis {
  const fromPrefix = (prefix: string, action: string) =>
    title.startsWith(prefix)
      ? emphasize(action, title.slice(prefix.length))
      : {};
  if (
    operation === 'load' ||
    operation === 'unload' ||
    (!operation && deployment)
  ) {
    if (title === 'Load model' || title === 'Start deployment')
      return emphasize('Load deployment', deployment);
    if (title === 'Unload model' || title === 'Stop deployment')
      return emphasize('Unload deployment', deployment);
    if (title.startsWith('Load '))
      return fromPrefix('Load ', 'Load deployment');
    if (title.startsWith('Unload '))
      return fromPrefix('Unload ', 'Unload deployment');
  }
  if (operation === 'shared_deployment_import' || !operation)
    if (title.startsWith('Import deployment: '))
      return fromPrefix('Import deployment: ', 'Import deployment');
  if (operation === 'download_files')
    return fromPrefix('Download files from ', 'Download model files');
  if (operation === 'download' && title.includes(' · '))
    return fromPrefix('Download ', 'Download model');
  if (operation === 'engine-install')
    return fromPrefix('Install ', 'Install engine');
  if (operation === 'engine-pull')
    return fromPrefix('Pull ', 'Pull engine image');
  return {};
}

export function activityEntries(
  events: OperationEvent[],
  deployments: Pick<Deployment, 'id' | 'name' | 'unit_id'>[],
  jobs: Job[] = [],
  requests: HistoryRequest[] = [],
): ActivityEntry[] {
  const groups = new Map<string, ActivityEntry>();
  const byId = new Map(deployments.map((d) => [d.id, d]));
  const liveUnits = new Set(deployments.map((d) => d.unit_id).filter(Boolean));
  const deploymentUnit = (target: string) => {
    const deployment = byId.get(target);
    return deployment
      ? deployment.unit_id || target
      : liveUnits.has(target)
        ? target
        : undefined;
  };
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const legacySequences = new Map<string, string>();
  const serverStops = new Map<string, ActivityEntry>();
  type OriginKind = 'deployment' | 'pool';
  type Origin = { id: string; seq: number };
  const origins: Record<OriginKind, Map<string, Origin>> = {
    deployment: new Map(),
    pool: new Map(),
  };
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = e.data || {},
      job = jobsById.get(text(data.id));
    if (
      e.kind === 'daemon' &&
      data.lifecycle_version === 1 &&
      (data.state === 'stopped' || data.state === 'ready')
    ) {
      const operation = text(data.operation_id);
      const started = data.state === 'ready';
      const unexpected = started && data.unexpected_stop === true;
      const prior =
        started && !unexpected && operation
          ? serverStops.get(operation)
          : undefined;
      if (prior) {
        prior.steps.push(e);
        prior.title = 'Server restart';
        prior.state = 'Ready';
        prior.ts = e.ts;
        prior.serverLifecycle = 'restart';
        serverStops.delete(operation);
      } else {
        const entry: ActivityEntry = {
          id: `server-lifecycle:${e.seq}`,
          ts: e.ts,
          title: unexpected
            ? 'Server restart'
            : started
              ? 'Server started'
              : 'Server stopped',
          state: unexpected ? 'Warning' : started ? 'Ready' : 'Stopped',
          steps: [e],
          links: [],
          serverLifecycle: unexpected
            ? 'unexpected-restart'
            : started
              ? 'started'
              : 'stopped',
        };
        groups.set(entry.id, entry);
        if (!started && operation) serverStops.set(operation, entry);
      }
      continue;
    }
    let id = text(data.operation_id) || (e.kind === 'job' ? text(data.id) : '');
    // Legacy state rows have explicit transition boundaries but no operation ID.
    // Never batch unrelated events by time proximity.
    if (!id && e.kind === 'state' && e.deployment_id) {
      const begins = ['VALIDATING', 'STOPPING'].includes(text(data.to));
      if (begins || !legacySequences.has(e.deployment_id))
        legacySequences.set(e.deployment_id, `event-${e.seq}`);
      id = legacySequences.get(e.deployment_id)!;
      if (['READY', 'FAILED', 'STOPPED', 'DEGRADED'].includes(text(data.to)))
        legacySequences.delete(e.deployment_id);
    }
    id ||= `event-${e.seq}`;
    const d = byId.get(e.deployment_id || '');
    const links: ActivityEntry['links'] = [];
    const target = e.deployment_id || text(data.deployment_id);
    const unit = deploymentUnit(target);
    const destructive = ['deployment_removed', 'pool_deleted'].includes(e.kind);
    const operation = text(data.operation) || job?.operation;
    let originLookupSeq: number | undefined;
    // The origin must be an earlier recorded creation or completed import
    // of this exact entity. Re-imports may reuse an ID, so prefer the latest
    // qualifying history row, never a matching display name or a routine save.
    if (target) {
      const resource = text(data.resource);
      const knownKind =
        resource === 'deployment' || resource === 'pool' ? resource : undefined;
      if (e.kind === 'deployment_created' && knownKind)
        origins[knownKind].set(target, { id, seq: e.seq });
      else if (
        e.kind === 'job' &&
        operation === 'shared_deployment_import' &&
        data.state === 'SUCCEEDED'
      )
        origins.deployment.set(target, { id, seq: e.seq });
      else if (
        (destructive || !unit) &&
        [
          'deployment_removed',
          'pool_deleted',
          'deployment_configuration',
          'deployment',
          'deployment_member_moved',
        ].includes(e.kind)
      ) {
        const kind =
          e.kind === 'deployment_removed' ||
          e.kind === 'deployment_member_moved'
            ? 'deployment'
            : e.kind === 'pool_deleted'
              ? 'pool'
              : knownKind;
        const deployment = origins.deployment.get(target);
        const pool = origins.pool.get(target);
        const origin = kind
          ? origins[kind].get(target)
          : deployment && pool
            ? undefined
            : deployment || pool;
        if (origin && origin.id !== id)
          links.push({
            label: 'View creation event',
            href: '#/' + eventsPath({ event: origin.seq }),
          });
        if (!origin && e.seq > 0 && Number.isSafeInteger(e.seq))
          originLookupSeq = e.seq;
      }
    }
    // A later event with the same reusable ID must not inherit an already
    // removed resource's lifecycle when its re-creation was not recorded.
    if (e.kind === 'deployment_removed' && target)
      origins.deployment.delete(target);
    if (e.kind === 'pool_deleted') {
      if (target) origins.pool.delete(target);
      if (Array.isArray(data.member_ids)) {
        for (const member of data.member_ids)
          if (typeof member === 'string') origins.deployment.delete(member);
      }
    }
    if (
      unit &&
      !destructive &&
      !(operation === 'shared_deployment_import' && data.state !== 'SUCCEEDED')
    ) {
      links.push({ label: 'Deployment', href: `#/deployments/${unit}` });
      links.push({
        label: 'Logs',
        href: `#/deployments/${unit}/logs${data.session_id ? `?member=${encodeURIComponent(target)}&run=${encodeURIComponent(text(data.session_id))}` : `?member=${encodeURIComponent(target)}`}`,
      });
    }
    const model = text(data.model_id) || job?.model_id;
    if (model)
      links.push({ label: 'Model', href: `#/models/installed/${model}` });
    const repo = text(data.repo) || job?.repo;
    if (repo && operation !== 'shared_deployment_import')
      links.push({ label: 'Downloads', href: '#/models/downloads' });
    let title: string;
    let state = text(data.to) || text(data.state) || 'Recorded';
    let detail = text(data.reason) || text(data.error);
    let presentation: Pick<ActivityEntry, 'action' | 'subject'> = {};
    const named = (action: string, subject: string) => {
      if (subject) presentation = { action, subject };
      return subject ? `${action} · ${subject}` : action;
    };
    if (e.kind === 'state') {
      const action =
        data.to === 'STOPPING' || data.to === 'STOPPED' ? 'Unload' : 'Load';
      const subject = d?.name || text(data.name);
      const runtimeExited =
        data.to === 'FAILED' &&
        (data.from === 'READY' || data.from === 'DEGRADED') &&
        text(data.reason).startsWith('Runtime exited');
      if (runtimeExited) {
        title = named('Runtime exited', subject);
      } else {
        title = subject ? `${action} ${subject}` : `${action} deployment`;
        presentation = emphasize(`${action} deployment`, subject);
      }
    } else if (e.kind === 'deployment_import_step') {
      title = named('Import deployment', text(data.deployment_name));
    } else if (e.kind === 'job') {
      title = job?.name || text(data.name) || '—';
      presentation = jobEmphasis(
        title,
        job?.operation || text(data.operation),
        d?.name || text(data.deployment_name),
      );
    } else if (e.kind === 'pressure') {
      state = data.active ? 'Warning' : 'Resolved';
      const conditions = data.active
        ? data.conditions
        : data.previous_conditions;
      const items = Array.isArray(conditions) ? conditions : [];
      title = items.length
        ? items
            .map(
              (c) =>
                `${c.resource} ${String(c.metric).replaceAll('_', ' ')} ${c.value} ${c.unit} ${c.direction} ${c.threshold} ${c.unit}`,
            )
            .join('; ')
        : '—';
      if (!data.active && items.length) title = `Recovered: ${title}`;
      links.push(
        { label: 'Host policy', href: '#/settings/host' },
        { label: 'Samples', href: '#/settings/history/samples' },
      );
    } else if (e.kind === 'daemon') {
      title = data.state === 'ready' ? 'Menagerie started' : 'Menagerie';
      state = data.state === 'ready' ? 'Ready' : state;
    } else if (e.kind === 'collector_error') {
      title = 'Collect hardware telemetry';
      state = 'Errored';
      links.push({ label: 'Samples', href: '#/settings/history/samples' });
    } else if (e.kind === 'collector_recovered') {
      title = 'Hardware telemetry restored';
      state = 'Resolved';
      links.push({ label: 'Samples', href: '#/settings/history/samples' });
    } else if (e.kind === 'recovery_required') {
      title = named('Restore deployment', d?.name || text(data.name));
      state = 'Errored';
    } else if (e.kind === 'deployment_created') {
      title = named(
        data.resource === 'pool'
          ? 'Created runtime pool'
          : 'Created deployment',
        text(data.name) || d?.name || '',
      );
      state = 'Succeeded';
    } else if (e.kind === 'deployment_configuration')
      title = named('Save configuration', d?.name || text(data.name));
    else if (e.kind === 'deployment_separated')
      title = named('Separate models', text(data.name));
    else if (e.kind === 'deployment')
      title = named(
        data.enabled ? 'Enable deployment' : 'Disable deployment',
        d?.name || text(data.name) || text(data.alias),
      );
    else if (e.kind === 'deployment_removed') {
      title = named('Removed deployment', text(data.name) || d?.name || '');
      const pool = text(data.pool);
      if (pool && pool !== text(data.name)) detail = `From ${pool}`;
    } else if (e.kind === 'pool_deleted') {
      title = named('Removed runtime pool', text(data.name));
      detail = 'The installed engine and model files were kept.';
    } else if (e.kind === 'deployment_member_moved')
      title = named(
        'Moved deployment between pools',
        d?.name || text(data.name),
      );
    else if (e.kind === 'install') title = 'Ran engine build step';
    else if (e.kind === 'model_storage_removed')
      title = 'Removed local model files';
    else if (e.kind === 'storage_cleanup') title = 'Cleared partial downloads';
    else if (e.kind === 'model_library_unavailable') {
      title = 'Could not refresh model library';
      state = 'Warning';
    } else if (e.kind === 'model_registration_failed') {
      title = 'Could not register downloaded model';
      state = 'Errored';
    } else if (e.kind === 'delete')
      title = `Remove ${text(data.kind) || 'resource'}`;
    else if (e.kind === 'purge')
      title = `Remove telemetry older than ${data.older_than_days ?? '—'} days`;
    else
      title =
        text(data.message) ||
        named('Recorded event', text(data.name) || e.kind.replaceAll('_', ' '));
    const prior = groups.get(id);
    if (prior) {
      prior.steps.push(e);
      prior.ts = e.ts;
      prior.state = state;
      if (e.kind === 'job') {
        if (presentation.subject || !prior.action) {
          prior.title = title;
          Object.assign(prior, presentation);
        }
      }
      if (detail) prior.detail = detail;
      if (originLookupSeq !== undefined)
        prior.originLookupSeq = originLookupSeq;
      for (const link of links)
        if (!prior.links.some((l) => l.href === link.href))
          prior.links.push(link);
    } else
      groups.set(id, {
        id,
        ts: e.ts,
        title,
        ...presentation,
        originLookupSeq,
        state,
        detail,
        steps: [e],
        links,
        job,
      });
  }
  for (const job of jobs) {
    const existing = groups.get(job.id);
    const result =
      job.result && typeof job.result === 'object' && 'id' in job.result
        ? text(job.result.id)
        : '';
    const download =
      job.operation === 'download' || job.name.startsWith('Download ');
    const resultRecord =
      job.result && typeof job.result === 'object'
        ? (job.result as Record<string, unknown>)
        : {};
    const title =
      job.name === 'Download model'
        ? `Download ${job.repo || text(resultRecord.repo) || '—'} · ${job.filename || text(resultRecord.name) || '—'}`
        : job.name;
    const links: ActivityEntry['links'] = [];
    const unit = job.deployment_id && deploymentUnit(job.deployment_id);
    if (
      unit &&
      (job.operation !== 'shared_deployment_import' ||
        job.state === 'SUCCEEDED')
    )
      links.push(
        { label: 'Deployment', href: `#/deployments/${unit}` },
        { label: 'Logs', href: `#/deployments/${unit}/logs` },
      );
    if (
      job.model_id ||
      (result &&
        (download ||
          job.operation === 'local-model' ||
          job.name === 'Add local model'))
    )
      links.push({
        label: 'Model',
        href: `#/models/installed/${job.model_id || result}`,
      });
    if (download)
      links.push({ label: 'Downloads', href: '#/models/downloads' });
    const presentation = jobEmphasis(
      title,
      job.operation || '',
      byId.get(job.deployment_id || '')?.name ||
        (job.deployment_id ? existing?.subject || '' : ''),
    );
    if (existing) {
      if (presentation.subject || !existing.action) {
        existing.title = title;
        Object.assign(existing, presentation);
      }
      existing.state = job.state;
      existing.job = job;
      existing.detail = job.error || existing.detail;
      for (const link of links)
        if (!existing.links.some((l) => l.href === link.href))
          existing.links.push(link);
    } else
      groups.set(job.id, {
        id: job.id,
        ts: job.ended_at || job.created_at,
        title,
        ...presentation,
        state: job.state,
        detail: job.error,
        steps: [],
        links,
        job,
      });
  }
  // The request history is already one record per request. Keep one stable
  // timeline key even if the same record appears more than once in a snapshot.
  for (const request of requests) {
    if (typeof request.ts !== 'number' || !Number.isFinite(request.ts))
      continue;
    const id = 'request:' + request.id;
    const deployment = byId.get(request.deployment_id || '');
    const name = request.data.model_alias || deployment?.name;
    const outcome = requestOutcome(request);
    groups.set(id, {
      id,
      ts: request.ts,
      title: name ? `Request · ${name}` : 'Inference request',
      ...emphasize('Inference request', name || ''),
      state: {
        complete: 'SUCCEEDED',
        failed: 'FAILED',
        cancelled: 'CANCELLED',
      }[outcome],
      steps: [],
      links: [],
      request: true,
      requestId: request.id,
    });
  }
  return [...groups.values()]
    .map((entry) => {
      const links = new Map<string, ActivityEntry['links'][number]>();
      for (const link of entry.links) {
        const key = link.href.split('?')[0];
        const previous = links.get(key);
        if (
          !previous ||
          link.href.includes('run=') ||
          !previous.href.includes('run=')
        )
          links.set(key, link);
      }
      return { ...entry, links: [...links.values()] };
    })
    .sort((a, b) => b.ts - a.ts);
}

export const activityTypes = {
  request: 'Request',
  download: 'Model download',
  engine: 'Engine install',
  'local-model': 'Model import',
  model: 'Model',
  deployment: 'Deployment',
  system: 'System',
} as const;

export function activityType(entry: ActivityEntry): keyof typeof activityTypes {
  if (entry.request) return 'request';
  const op =
    entry.job?.operation ||
    entry.steps.map((step) => text(step.data?.operation)).find(Boolean);
  if (op === 'download' || op === 'download_files') return 'download';
  if (op === 'shared_deployment_import') return 'deployment';
  if (
    op === 'engine-install' ||
    op === 'engine-pull' ||
    entry.steps.some(
      (step) =>
        step.kind === 'install' ||
        (step.kind === 'delete' && text(step.data?.kind) === 'runtimes'),
    )
  )
    return 'engine';
  if (op === 'local-model') return 'local-model';
  if (op === 'load' || op === 'unload') return 'deployment';
  // Older records did not persist a kind for these specific job names.
  if (!op && (entry.job || entry.steps.some((step) => step.kind === 'job'))) {
    if (/^Download\b/.test(entry.title)) return 'download';
    if (/^(Install|Pull|Build runtime)\b/.test(entry.title)) return 'engine';
    if (entry.title === 'Add local model') return 'local-model';
  }
  if (
    entry.job?.deployment_id ||
    entry.steps.some((step) =>
      [
        'state',
        'deployment',
        'deployment_configuration',
        'deployment_created',
        'deployment_separated',
        'deployment_removed',
        'deployment_member_moved',
        'pool_deleted',
      ].includes(step.kind),
    )
  )
    return 'deployment';
  if (
    entry.job?.model_id ||
    entry.steps.some(
      (step) =>
        Boolean(step.data?.model_id) ||
        [
          'model_storage_removed',
          'model_library_unavailable',
          'model_registration_failed',
        ].includes(step.kind) ||
        (step.kind === 'delete' &&
          ['model', 'artifact'].includes(text(step.data?.kind))),
    ) ||
    /^(Inspect model capabilities|Refresh (chat|model) templates)$/.test(
      entry.title,
    )
  )
    return 'model';
  return 'system';
}

export const activityOutcomes = {
  active: 'In progress',
  success: 'Completed',
  failed: 'Failed or warning',
  cancelled: 'Cancelled',
  recorded: 'Recorded',
} as const;

export function activityOutcome(
  entry: ActivityEntry,
): keyof typeof activityOutcomes {
  if (
    activityType(entry) === 'download' &&
    downloadHasFailedFiles(entry.job, entry.steps)
  )
    return 'failed';
  switch (entry.state.toUpperCase()) {
    case 'QUEUED':
    case 'RUNNING':
    case 'STOPPING':
    case 'STARTING':
    case 'LOADING':
    case 'VALIDATING':
      return 'active';
    case 'SUCCEEDED':
    case 'READY':
    case 'STOPPED':
    case 'RESOLVED':
      return 'success';
    case 'FAILED':
    case 'ERRORED':
    case 'DEGRADED':
    case 'WARNING':
      return 'failed';
    case 'CANCELLED':
    case 'CANCELED':
      return 'cancelled';
    default:
      return 'recorded';
  }
}

export function activitySections(entries: ActivityEntry[], today = new Date()) {
  const key = (d: Date) =>
    [d.getFullYear(), d.getMonth(), d.getDate()].join('-');
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const past = new Map<
    string,
    { id: string; title: string; entries: ActivityEntry[] }
  >();
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  for (const entry of [...entries].sort((a, b) => b.ts - a.ts)) {
    const date = new Date(entry.ts * 1000);
    const id = key(date);
    const section = past.get(id) ?? {
      id,
      title:
        id === key(today)
          ? 'Today'
          : id === key(yesterday)
            ? 'Yesterday'
            : format.format(date),
      entries: [],
    };
    section.entries.push(entry);
    past.set(id, section);
  }
  return [...past.values()];
}

/** Reveal only an omission, not which events (or how many) were hidden. */
export function activityWithGaps(
  entries: ActivityEntry[],
  passes: (entry: ActivityEntry) => boolean,
) {
  return activitySections(entries).flatMap(({ id, entries: day }) => {
    const result: ActivityEntry[] = [];
    const omission = (key: string, ts: number): ActivityEntry => ({
      id: 'gap:' + key,
      ts,
      title: '',
      state: '',
      steps: [],
      links: [],
      omitted: true,
    });
    let hiddenRun = false;
    for (const entry of day) {
      if (!passes(entry)) {
        hiddenRun = true;
        continue;
      }
      // Day headings already reveal the date, but a gap should never carry
      // the time, identity, or count of any omitted record.
      if (hiddenRun) result.push(omission(entry.id, entry.ts));
      result.push(entry);
      hiddenRun = false;
    }
    return result.length ? result : [omission('day:' + id, day[0].ts)];
  });
}
