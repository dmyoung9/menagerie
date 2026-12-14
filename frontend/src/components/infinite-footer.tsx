import { useEffect, useEffectEvent, useRef } from 'react';
import { Button } from '@/components/ui/button';

export function InfiniteFooter({
  more,
  busy = false,
  error,
  load,
  label,
  progress,
}: {
  more: boolean;
  busy?: boolean;
  error?: string;
  load: () => void;
  label: string;
  progress?: number;
}) {
  const end = useRef<HTMLDivElement>(null);
  const next = useEffectEvent(() => {
    if (more && !busy && !error) load();
  });
  useEffect(() => {
    const sentinel = end.current;
    if (
      !sentinel ||
      !more ||
      busy ||
      error ||
      !('IntersectionObserver' in window)
    )
      return;
    const watcher = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) next();
      },
      { rootMargin: '240px 0px' },
    );
    watcher.observe(sentinel);
    return () => watcher.disconnect();
  }, [more, busy, error, progress]);

  if (!more && !busy && !error) return null;
  return (
    <div ref={end} className="mt-3 min-h-2" data-infinite-footer={label}>
      {busy && (
        <p role="status" className="text-sm text-muted-foreground">
          Loading {label}…
        </p>
      )}
      {error && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-muted-foreground">
            {error}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={load}>
            Retry {label}
          </Button>
        </div>
      )}
      {more && !busy && !error && !('IntersectionObserver' in window) && (
        <Button type="button" variant="outline" size="sm" onClick={load}>
          Load {label}
        </Button>
      )}
    </div>
  );
}
