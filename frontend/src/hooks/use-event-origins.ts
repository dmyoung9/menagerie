import { useEffect, useRef, useState } from 'react';
import { operationEvent } from '@/contracts';
import type { OperationEvent } from '@/types';
import { isRecord } from '@/ui';

type OriginResult = OperationEvent | null | 'unavailable';

const batchSize = 50;

function approvedOrigin(value: unknown, source: number): OperationEvent | null {
  if (!value) return null;
  try {
    const event = operationEvent(value, 'event origin');
    const data = event.data;
    if (!Number.isSafeInteger(event.seq) || !event.deployment_id) return null;
    if (event.seq <= 0 || event.seq >= source) return null;
    if (event.kind === 'deployment_created') return event;
    return event.kind === 'job' &&
      data?.state === 'SUCCEEDED' &&
      data.operation === 'shared_deployment_import'
      ? event
      : null;
  } catch {
    return null;
  }
}

/** Cache hits and misses for this Events view. Request bounded batches, never
 * retry a settled ID on live updates, and tolerate older servers without the route. */
export function useEventOrigins(
  enabled: boolean,
  sources: number[],
  direct: number | null,
) {
  const [results, setResults] = useState<Map<number, OriginResult>>(
    () => new Map(),
  );
  const [unsupported, setUnsupported] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      const controller = inFlight.current;
      inFlight.current = null;
      controller?.abort();
    },
    [],
  );
  const batch =
    !enabled || unsupported
      ? []
      : direct !== null && !results.has(direct)
        ? [direct]
        : [...new Set(sources)]
            .filter((seq) => !results.has(seq))
            .slice(0, batchSize);
  const key = batch.join(',');

  useEffect(() => {
    if (!key || inFlight.current) return;
    const identifiers = key.split(',').map(Number);
    const controller = new AbortController();
    inFlight.current = controller;
    const disposed = () => inFlight.current !== controller;
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    async function lookup() {
      try {
        const query = new URLSearchParams();
        for (const seq of identifiers) query.append('seq', String(seq));
        const response = await fetch('/api/events/origins?' + query, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (disposed()) return;
        if (response.status === 404) {
          setUnsupported(true);
          return;
        }
        if (!response.ok) throw new Error('Event origin lookup failed');
        const data: unknown = await response.json();
        if (!isRecord(data) || !isRecord(data.origins))
          throw new Error('Invalid event origin response');
        const origins = data.origins;
        if (!disposed())
          setResults((previous) => {
            const next = new Map(previous);
            for (const seq of identifiers)
              next.set(seq, approvedOrigin(origins[String(seq)], seq));
            return next;
          });
      } catch {
        if (!disposed())
          setResults((previous) => {
            const next = new Map(previous);
            for (const seq of identifiers) next.set(seq, 'unavailable');
            return next;
          });
      } finally {
        window.clearTimeout(timeout);
        if (!disposed()) inFlight.current = null;
      }
    }
    void lookup();
  }, [key, results]);

  return {
    get: (seq: number) =>
      results.has(seq)
        ? results.get(seq)
        : unsupported
          ? 'unavailable'
          : undefined,
  };
}
