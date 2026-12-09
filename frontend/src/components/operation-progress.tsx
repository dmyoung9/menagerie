import { Progress } from '@/components/ui/progress';
import { bytes, duration, memoryTick } from '@/lib/formatters';
import { downloadProgress } from '@/lib/download-progress';
import type { Job } from '@/types';

export function OperationProgress({
  job,
  compact = false,
  showTransferRate = !compact,
}: {
  job: Job;
  compact?: boolean;
  showTransferRate?: boolean;
}) {
  if (job.error) return <p className="error-text">{job.error}</p>;
  if (!['QUEUED', 'RUNNING', 'STOPPING'].includes(job.state))
    return <p className="muted">{job.progress}</p>;

  const local =
    job.operation === 'local-model' || job.name === 'Add local model';
  const transfer = job.state === 'RUNNING' ? downloadProgress(job) : null;
  const fraction = transfer
    ? `${bytes(transfer.done)} / ${transfer.total === null ? 'Unknown total' : bytes(transfer.total)}`
    : null;
  const phase =
    transfer && (!job.transfer || !job.progress)
      ? 'Downloading'
      : job.progress || (job.state === 'QUEUED' ? 'Queued' : 'Working…');
  const label = compact
    ? `Progress for ${job.name}`
    : transfer && !local && !job.name.startsWith('Install ')
      ? `Download ${job.name}`
      : `Progress for ${job.name}`;
  const percent = transfer?.percent ?? null;

  return (
    <div className={`flex min-w-0 flex-col gap-2 ${compact ? 'pt-1' : 'pt-2'}`}>
      <div className="flex flex-wrap justify-between gap-x-2 tabular-nums">
        <span
          title={
            transfer
              ? `${transfer.done.toLocaleString()} / ${transfer.total?.toLocaleString() ?? '?'} bytes`
              : undefined
          }
        >
          {phase}
          {fraction ? ` · ${fraction}` : ''}
        </span>
        {percent !== null && <span>{Math.floor(percent)}%</span>}
      </div>
      <Progress
        aria-label={label}
        aria-valuetext={fraction ?? phase}
        value={percent}
      />
      {showTransferRate && transfer && (
        <span className="text-muted-foreground tabular-nums">
          {transfer.rate === null
            ? 'Estimating time remaining…'
            : `${memoryTick(transfer.rate / 1048576, 1)}/s · ${transfer.total === null ? 'Time remaining unknown' : duration((transfer.total - transfer.done) / transfer.rate) + ' remaining'}`}
        </span>
      )}
    </div>
  );
}
