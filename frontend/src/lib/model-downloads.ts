import type { Job } from '@/types';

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
