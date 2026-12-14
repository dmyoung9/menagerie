import type { Artifact, Deployment, Job, OperationEvent } from '@/types';

export function downloadActive(job: Job) {
  return ['RUNNING', 'QUEUED', 'STOPPING'].includes(job.state);
}

export function modelDownloads(jobs: Job[]) {
  return jobs
    .filter(
      (job) =>
        job.operation === 'download' ||
        job.operation === 'download_files' ||
        (!job.operation && job.name.startsWith('Download ')),
    )
    .sort((a, b) => b.created_at - a.created_at);
}

export function pendingFirstDownload(jobs: Job[]) {
  const downloads = modelDownloads(jobs);
  const latest = downloads[0];
  return (
    downloads.find(downloadActive) ??
    (latest?.state === 'FAILED' ? latest : undefined)
  );
}

export function jobResultObject(job?: Job): Record<string, unknown> {
  return job?.result && typeof job.result === 'object'
    ? (job.result as Record<string, unknown>)
    : {};
}

export function downloadHasFailedFiles(
  job?: Job,
  steps: OperationEvent[] = [],
) {
  const failed = jobResultObject(job).failed;
  return (
    (typeof failed === 'number' && failed > 0) ||
    steps.some((step) => {
      const count = step.data?.failed_file_count;
      return typeof count === 'number' && count > 0;
    })
  );
}

export function partiallyDownloaded(job?: Job, steps: OperationEvent[] = []) {
  if (!downloadHasFailedFiles(job, steps)) return false;
  const result = jobResultObject(job);
  if (Array.isArray(result.files))
    return result.files.some(
      (file: unknown) => record(file).status === 'downloaded',
    );
  if (typeof result.downloaded === 'number') return result.downloaded > 0;
  return steps.some((step) => {
    const failed = step.data?.failed_file_count;
    const names = step.data?.file_names;
    return (
      typeof failed === 'number' &&
      failed > 0 &&
      Array.isArray(names) &&
      names.length > failed
    );
  });
}

/** Repository-relative paths recorded by the downloader. Never treat opaque
 * selection/group IDs, display titles, or current inventory as historical files. */
export function recordedDownloadFiles(job?: Job, steps: OperationEvent[] = []) {
  const roles = new Map<string, string>();
  const names = new Set<string>();
  function add(value: unknown, role?: string) {
    if (
      typeof value !== 'string' ||
      !value.trim() ||
      value === '__safetensors__'
    )
      return;
    names.add(value);
    if (role) roles.set(value, role);
  }
  function addNames(values: unknown) {
    if (Array.isArray(values)) for (const value of values) add(value);
  }
  function addRecords(values: unknown) {
    if (Array.isArray(values))
      for (const value of values)
        if (value && typeof value === 'object' && 'name' in value)
          add(value.name);
  }
  const selection = job?.download_selection;
  addNames(job?.file_names);
  for (const step of steps) {
    addNames(step.data?.file_names);
    add(
      step.data?.filename,
      step.data?.operation === 'download' ? 'Model weights' : undefined,
    );
    const recordedSelection = step.data?.download_selection;
    if (recordedSelection && typeof recordedSelection === 'object') {
      if ('projector' in recordedSelection)
        add(recordedSelection.projector, 'Multimodal projector');
      if ('draft' in recordedSelection)
        add(recordedSelection.draft, 'MTP draft head');
    }
  }
  const result = jobResultObject(job);
  addRecords(result.files);
  const metadata = result.metadata;
  if (metadata && typeof metadata === 'object') {
    if ('shards' in metadata) addRecords(metadata.shards);
    if ('repository_filename' in metadata) add(metadata.repository_filename);
  }
  add(
    job?.filename,
    job?.operation === 'download' ? 'Model weights' : undefined,
  );
  add(selection?.projector, 'Multimodal projector');
  add(selection?.draft, 'MTP draft head');
  // In older completed file jobs a standalone selection ID is its path.
  // Reserved bundle/shard IDs are opaque even when they look like filenames;
  // show their members only when the downloader recorded the resolved files.
  if (!names.size) {
    function legacySelection(values: unknown) {
      if (Array.isArray(values))
        for (const value of values)
          if (typeof value === 'string' && !/^(bundle-|gguf-)/.test(value))
            add(value);
    }
    if (job?.operation === 'download_files' && job.state === 'SUCCEEDED')
      legacySelection(job.selected);
    for (const step of steps)
      if (
        step.data?.operation === 'download_files' &&
        step.data.state === 'SUCCEEDED'
      )
        legacySelection(step.data.selected);
  }
  return [...names].map((name) => ({ name, label: roles.get(name) }));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function isModelDownload(operation: unknown) {
  return operation === 'download' || operation === 'download_files';
}

function pinnedRevision(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

/** Work only with retained history. A repository or a filename on its own
 * cannot distinguish quants and revisions. Legacy rows without sufficient
 * identity stay in global Events, not an unrelated deployment's history. */
export function deploymentModelDownloadScope(
  deployment: Pick<Deployment, 'artifact_id'>,
  artifacts: Artifact[],
  jobs: Job[],
  events: OperationEvent[],
): { jobs: Job[]; events: OperationEvent[] } {
  const artifact = artifacts.find(({ id }) => id === deployment.artifact_id);
  if (!deployment.artifact_id) return { jobs: [], events: [] };
  const metadata = artifact?.metadata;
  const paths = new Set(
    [
      ...(artifact?.weight_files ?? []),
      metadata?.repository_filename,
      metadata?.projector?.name,
      metadata?.draft_head?.name,
      ...(Array.isArray(metadata?.shards)
        ? metadata.shards.map((shard: unknown) => record(shard).name)
        : []),
    ].filter((name): name is string => typeof name === 'string' && !!name),
  );
  const jobsById = new Map(jobs.map((job) => [job.id, job]));
  const eventId = (step: OperationEvent) => {
    const id = step.data?.id ?? step.data?.operation_id;
    return step.kind === 'job' && typeof id === 'string' ? id : undefined;
  };
  const stepsById = new Map<string, OperationEvent[]>();
  for (const step of events) {
    const id = eventId(step);
    if (!id) continue;
    const steps = stepsById.get(id);
    if (steps) steps.push(step);
    else stepsById.set(id, [step]);
  }
  const matched = new Set<string>();
  const candidates = new Set([...jobsById.keys(), ...stepsById.keys()]);
  for (const id of candidates) {
    const job = jobsById.get(id);
    const steps = stepsById.get(id) ?? [];
    const data = steps.map((step) => step.data ?? {});
    const operation =
      job?.operation ??
      data.find((row) => isModelDownload(row.operation))?.operation;
    if (!isModelDownload(operation)) continue;
    const result = jobResultObject(job);
    const modelIds = [
      job?.model_id,
      ...(operation === 'download' ? [result.id] : []),
      ...data.map((row) => row.model_id),
    ].filter((value): value is string => typeof value === 'string' && !!value);
    if (modelIds.length) {
      if (modelIds.every((modelId) => modelId === deployment.artifact_id))
        matched.add(id);
      continue;
    }
    if (
      !artifact?.repo ||
      !pinnedRevision(artifact.source_revision) ||
      !paths.size
    )
      continue;
    const repos = [
      job?.repo,
      result.repo,
      ...data.map((row) => row.repo),
    ].filter((repo): repo is string => typeof repo === 'string' && !!repo);
    const revisions = [
      job?.download_selection?.source_revision,
      result.source_revision,
      ...data.flatMap((row) => [
        row.source_revision,
        row.revision,
        record(row.download_selection).source_revision,
      ]),
    ].filter(pinnedRevision);
    if (
      repos.length &&
      repos.every((repo) => repo === artifact.repo) &&
      revisions.length &&
      revisions.every((revision) => revision === artifact.source_revision) &&
      recordedDownloadFiles(job, steps).some(({ name }) => paths.has(name))
    )
      matched.add(id);
  }
  return {
    jobs: jobs.filter((job) => matched.has(job.id)),
    events: events.filter((step) => {
      const id = eventId(step);
      return id !== undefined && matched.has(id);
    }),
  };
}
