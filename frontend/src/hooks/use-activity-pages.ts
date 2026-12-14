import { useCallback, useEffect, useRef, useState } from 'react';
import { historyRequest, operationEvent } from '@/contracts';
import { array, nullable, number, object, optional, string } from '@/decode';
import { api, readApi } from '@/ui';

const decode = object({
  events: array(operationEvent),
  requests: array(historyRequest),
  next: nullable(string),
  through: optional(nullable(number)),
});
type Page = ReturnType<typeof decode>;

export function useActivityPages(
  enabled: boolean,
  deployment?: string,
  event?: string,
  request?: string,
) {
  const [pages, setPages] = useState<Page[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);

  const fetchPage = useCallback(
    async (cursor?: string) => {
      if (!enabled || active.current) return;
      const controller = new AbortController();
      active.current = controller;
      setBusy(true);
      setError('');
      const params = new URLSearchParams();
      if (deployment) params.set('deployment_id', deployment);
      if (cursor) params.set('before', cursor);
      else {
        if (event && /^[1-9]\d{0,15}$/.test(event)) params.set('event', event);
        if (request) params.set('request', request.slice(0, 128));
      }
      const timer = window.setTimeout(() => controller.abort(), 10000);
      try {
        const page = await readApi(
          '/api/events/history?' + params,
          decode,
          undefined,
          (url) => api(url, undefined, controller.signal),
        );
        if (active.current !== controller) return;
        if (cursor && page.next === cursor)
          throw new Error('History cursor did not advance');
        setPages((previous) => (cursor ? [...previous, page] : [page]));
      } catch {
        if (active.current === controller)
          setError('Older activity could not load.');
      } finally {
        clearTimeout(timer);
        if (active.current === controller) {
          active.current = null;
          setBusy(false);
        }
      }
    },
    [deployment, enabled, event, request],
  );

  useEffect(() => {
    if (!enabled) return;
    setPages([]);
    void fetchPage();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [enabled, fetchPage]);

  const cursor = pages.at(-1)?.next;
  return {
    pages,
    busy,
    error,
    more: enabled && (pages.length === 0 || Boolean(cursor)),
    load: () => void fetchPage(cursor || undefined),
  };
}
