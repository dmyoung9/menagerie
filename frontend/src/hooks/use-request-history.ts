import { useEffect, useState } from 'react';
import { historyRequest } from '@/contracts';
import { array } from '@/decode';
import type { HistoryRequest } from '@/types';
import { api, message, readApi } from '@/ui';

const empty: HistoryRequest[] = [];

/** Read only the existing bounded request history, keeping the last good rows on errors. */
export function useRequestHistory(deploymentId?: string, compact = false) {
  const [snapshot, setSnapshot] = useState<{
    scope?: string;
    rows: HistoryRequest[];
    error?: string;
  }>();
  useEffect(() => {
    let alive = true;
    let controller: AbortController | undefined;
    async function load() {
      if (controller || document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      const timeout = window.setTimeout(() => controller?.abort(), 8000);
      try {
        const query = new URLSearchParams();
        if (deploymentId) query.set('deployment_id', deploymentId);
        if (compact) query.set('limit', '4');
        const path = '/api/history/requests' + (query.size ? '?' + query : '');
        const rows = await readApi(
          path,
          array(historyRequest),
          undefined,
          (url) => api(url, undefined, signal),
        );
        if (alive) setSnapshot({ scope: deploymentId, rows });
      } catch (error) {
        if (alive)
          setSnapshot((prior) => ({
            scope: deploymentId,
            rows:
              prior?.scope === deploymentId ? (prior?.rows ?? empty) : empty,
            error: message(error),
          }));
      } finally {
        window.clearTimeout(timeout);
        controller = undefined;
      }
    }
    void load();
    const timer = window.setInterval(load, compact ? 15000 : 5000);
    document.addEventListener('visibilitychange', load);
    return () => {
      alive = false;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [deploymentId, compact]);
  return {
    loaded: snapshot !== undefined && snapshot.scope === deploymentId,
    rows: snapshot?.scope === deploymentId ? (snapshot?.rows ?? empty) : empty,
    error: snapshot?.scope === deploymentId ? snapshot?.error : undefined,
  };
}
