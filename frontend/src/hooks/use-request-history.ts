import { useEffect, useState } from 'react';
import { historyRequest } from '@/contracts';
import { array } from '@/decode';
import type { HistoryRequest } from '@/types';
import { api, message, readApi } from '@/ui';

const empty: HistoryRequest[] = [];

/** Live timelines request only records after the last successful cursor. */
export function useRequestHistory(
  deploymentId?: string,
  compact = false,
  incremental = false,
) {
  const [snapshot, setSnapshot] = useState<{
    scope?: string;
    rows: HistoryRequest[];
    error?: string;
  }>();
  useEffect(() => {
    let alive = true;
    let controller: AbortController | undefined;
    let cursor: { ts: number; id: string } | undefined;
    let catchUp: number | undefined;
    async function load() {
      if (controller || document.hidden) return;
      window.clearTimeout(catchUp);
      controller = new AbortController();
      const { signal } = controller;
      const timeout = window.setTimeout(() => controller?.abort(), 8000);
      try {
        const query = new URLSearchParams();
        if (deploymentId) query.set('deployment_id', deploymentId);
        if (compact) query.set('limit', '4');
        else if (incremental) query.set('limit', '60');
        if (incremental && cursor) {
          query.set('after_ts', String(cursor.ts));
          query.set('after_id', cursor.id);
        }
        const path = '/api/history/requests' + (query.size ? '?' + query : '');
        const rows = await readApi(
          path,
          array(historyRequest),
          undefined,
          (url) => api(url, undefined, signal),
        );
        if (!alive) return;
        if (!incremental) {
          setSnapshot({ scope: deploymentId, rows });
        } else {
          const newest = cursor ? rows.at(-1) : rows[0];
          const initial = !cursor;
          const moved =
            newest && (newest.ts !== cursor?.ts || newest.id !== cursor?.id);
          if (newest?.ts !== undefined)
            cursor = { ts: newest.ts, id: newest.id };
          else cursor ??= { ts: 0, id: '' };
          if (!initial && moved && rows.length === 60)
            catchUp = window.setTimeout(load, 150);
          setSnapshot((previous) => {
            if (initial || previous?.scope !== deploymentId)
              return { scope: deploymentId, rows };
            if (!rows.length && previous && !previous.error) return previous;
            const merged = new Map(
              (previous?.rows ?? empty).map((row) => [row.id, row]),
            );
            for (const row of rows) merged.set(row.id, row);
            return { scope: deploymentId, rows: [...merged.values()] };
          });
        }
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
      window.clearTimeout(catchUp);
      document.removeEventListener('visibilitychange', load);
    };
  }, [deploymentId, compact, incremental]);
  return {
    loaded: snapshot !== undefined && snapshot.scope === deploymentId,
    rows: snapshot?.scope === deploymentId ? (snapshot?.rows ?? empty) : empty,
    error: snapshot?.scope === deploymentId ? snapshot?.error : undefined,
  };
}
