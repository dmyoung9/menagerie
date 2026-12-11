import type { Job, OperationEvent } from '@/types';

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

export function partiallyDownloaded(job?: Job, steps: OperationEvent[] = []) {
  const failed = jobResultObject(job).failed;
  return (
    (typeof failed === 'number' && failed > 0) ||
    steps.some((step) => {
      const count = step.data?.failed_file_count;
      return typeof count === 'number' && count > 0;
    })
  );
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
