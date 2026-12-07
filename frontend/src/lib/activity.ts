import type { Deployment, Job, OperationEvent } from '../types/index.ts';

export type ActivityEntry = {
  id: string;
  ts: number;
  title: string;
  state: string;
  steps: OperationEvent[];
  links: { label: string; href: string }[];
  detail?: string;
  job?: Job;
};
const text = (v: unknown) => (typeof v === 'string' ? v : '');
export function activityEntries(
  events: OperationEvent[],
  deployments: Pick<Deployment, 'id' | 'name' | 'unit_id'>[],
  jobs: Job[] = [],
): ActivityEntry[] {
  const groups = new Map<string, ActivityEntry>();
  const byId = new Map(deployments.map((d) => [d.id, d]));
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const legacySequences = new Map<string, string>();
  for (const e of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = e.data || {},
      job = jobsById.get(text(data.id));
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
    if (target) {
      const unit = byId.get(target)?.unit_id || target;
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
    if (repo) links.push({ label: 'Downloads', href: '#/models/downloads' });
    let title: string;
    let state = text(data.to) || text(data.state) || 'Recorded';
    const detail = text(data.reason) || text(data.error);
    if (e.kind === 'state') {
      const action =
        data.to === 'STOPPING' || data.to === 'STOPPED' ? 'Unload' : 'Load';
      title = `${action} ${d?.name || text(data.name) || '—'}`;
    } else if (e.kind === 'job') title = job?.name || text(data.name) || '—';
    else if (e.kind === 'pressure') {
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
      title = `Restore ${d?.name || text(data.name) || '—'}`;
      state = 'Errored';
    } else if (e.kind === 'deployment_configuration')
      title = `Save configuration · ${d?.name || text(data.name) || '—'}`;
    else if (e.kind === 'deployment_separated')
      title = `Separate models · ${text(data.name) || '—'}`;
    else if (e.kind === 'deployment')
      title = `${data.enabled ? 'Enable' : 'Disable'} ${d?.name || text(data.name) || text(data.alias) || '—'}`;
    else if (e.kind === 'delete')
      title = `Remove ${text(data.kind) || 'resource'}`;
    else if (e.kind === 'purge')
      title = `Remove telemetry older than ${data.older_than_days ?? '—'} days`;
    else
      title = text(data.name) || text(data.message) || text(data.reason) || '—';
    const prior = groups.get(id);
    if (prior) {
      prior.steps.push(e);
      prior.ts = e.ts;
      prior.state = state;
      if (e.kind === 'job') prior.title = title;
      if (detail) prior.detail = detail;
      for (const link of links)
        if (!prior.links.some((l) => l.href === link.href))
          prior.links.push(link);
    } else
      groups.set(id, {
        id,
        ts: e.ts,
        title,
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
    if (job.deployment_id)
      links.push(
        { label: 'Deployment', href: `#/deployments/${job.deployment_id}` },
        { label: 'Logs', href: `#/deployments/${job.deployment_id}/logs` },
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
    if (existing) {
      existing.title = title;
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
        state: job.state,
        detail: job.error,
        steps: [],
        links,
        job,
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
  download: 'Model download',
  engine: 'Engine install',
  'local-model': 'Model import',
  deployment: 'Deployment',
  system: 'System',
} as const;

export function activityType(entry: ActivityEntry): keyof typeof activityTypes {
  const op =
    entry.job?.operation ||
    entry.steps.map((step) => text(step.data?.operation)).find(Boolean);
  if (op === 'download' || op === 'download_files') return 'download';
  if (op === 'engine-install' || op === 'engine-pull') return 'engine';
  if (op === 'local-model') return 'local-model';
  if (op === 'load' || op === 'unload') return 'deployment';
  // Older records did not persist a kind for these specific job names.
  if (!op && (entry.job || entry.steps.some((step) => step.kind === 'job'))) {
    if (/^Download\b/.test(entry.title)) return 'download';
    if (/^(Install|Pull)\b/.test(entry.title)) return 'engine';
    if (entry.title === 'Add local model') return 'local-model';
  }
  if (
    entry.job?.deployment_id ||
    entry.steps.some((step) =>
      [
        'state',
        'deployment',
        'deployment_configuration',
        'deployment_separated',
      ].includes(step.kind),
    )
  )
    return 'deployment';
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
  switch (entry.state.toUpperCase()) {
    case 'QUEUED':
    case 'RUNNING':
    case 'STOPPING':
    case 'STARTING':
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
  const active: ActivityEntry[] = [];
  const format = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  for (const entry of entries) {
    if (activityOutcome(entry) === 'active') {
      active.push(entry);
      continue;
    }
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
  const startedAt = (entry: ActivityEntry) =>
    entry.job?.created_at ?? entry.steps[0]?.ts ?? entry.ts;
  return [
    ...(active.length
      ? [
          {
            id: 'active',
            title: 'In progress',
            entries: active.sort((a, b) => startedAt(b) - startedAt(a)),
          },
        ]
      : []),
    ...past.values(),
  ];
}
