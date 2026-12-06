import { Square } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/ui';
import type { Job } from '@/types';

export function DownloadStop({
  job,
  refresh,
}: {
  job: Job;
  refresh: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  if (!['download', 'download_files'].includes(job.operation ?? ''))
    return null;
  if (!['QUEUED', 'RUNNING', 'STOPPING'].includes(job.state)) return null;
  const stopping = job.state === 'STOPPING' || pending;

  async function stop() {
    setError('');
    setPending(true);
    try {
      await api(`/api/downloads/${encodeURIComponent(job.id)}/stop`, {});
      refresh();
    } catch (error) {
      setError(
        error instanceof Error ? error.message : 'Could not stop download.',
      );
      setPending(false);
    }
  }

  return (
    <div className="min-w-0 shrink-0">
      <Button
        size="sm"
        variant="outline"
        disabled={stopping}
        onClick={() => void stop()}
      >
        <Square className="size-3.5" aria-hidden />
        {stopping ? 'Stopping…' : 'Stop download'}
      </Button>
      {error && (
        <p role="alert" className="mt-1 break-words text-sm">
          {error}
        </p>
      )}
    </div>
  );
}
