import type { HistoryRequest } from '../types/index.ts';
import { finite } from './formatters.ts';

export const requestOutcomes = {
  complete: 'Complete',
  cancelled: 'Cancelled',
  failed: 'Failed',
} as const;

export function requestOutcome(
  row: HistoryRequest,
): keyof typeof requestOutcomes {
  if (!row.data.error) return 'complete';
  return row.data.error === 'client_cancelled' ? 'cancelled' : 'failed';
}

export function requestDuration(seconds: unknown) {
  if (!finite(seconds) || seconds < 0) return '—';
  if (seconds === 0) return '0 ms';
  if (seconds < 0.001) return '<1 ms';
  if (seconds < 1) return `${Math.round(seconds * 1000)} ms`;
  if (seconds < 60) return `${Number(seconds.toFixed(2))} s`;
  return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

export function requestPhases(row: HistoryRequest) {
  const { latency: total, ttft: first } = row.data;
  return finite(total) && finite(first) && first >= 0 && total >= first
    ? {
        total,
        first,
        after: total - first,
        percent: total ? (first / total) * 100 : 0,
      }
    : null;
}

export const requestSortFields = {
  ts: 'Time',
  ttft: 'First token',
  latency: 'Total time',
  prompt_tokens: 'Prompt tokens',
  output_tokens: 'Output tokens',
} as const;

export type RequestSortField = keyof typeof requestSortFields;
export function sortRequests(
  rows: HistoryRequest[],
  field: RequestSortField,
  desc: boolean,
) {
  const value = (row: HistoryRequest) =>
    field === 'ts' ? row.ts : row.data[field];
  return [...rows].sort((a, b) => {
    const aa = value(a);
    const bb = value(b);
    if (!finite(aa) || !finite(bb)) {
      if (finite(aa)) return -1;
      if (finite(bb)) return 1;
      return 0;
    }
    return (aa - bb) * (desc ? -1 : 1);
  });
}
