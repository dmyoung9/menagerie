import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HistoryRequest } from '../src/types/index.ts';
import {
  requestDuration,
  requestOutcome,
  requestPhases,
  sortRequests,
} from '../src/lib/request-timeline.ts';

const row = (id: string, data: HistoryRequest['data']): HistoryRequest => ({
  id,
  data,
});
test('request timings preserve milliseconds, zero, and missing values', () => {
  assert.equal(requestDuration(0.037), '37 ms');
  assert.equal(requestDuration(0.0002), '<1 ms');
  assert.equal(requestDuration(0), '0 ms');
  assert.equal(requestDuration(null), '—');
  assert.equal(requestDuration(90.6), '1m 30s');
  assert.deepEqual(requestPhases(row('a', { ttft: 0.25, latency: 1 })), {
    total: 1,
    first: 0.25,
    after: 0.75,
    percent: 25,
  });
  assert.equal(requestPhases(row('a', { ttft: null, latency: 1 })), null);
  assert.equal(requestPhases(row('a', { ttft: 2, latency: 1 })), null);
});
test('request outcomes and sort keep cancelled and missing timings distinct', () => {
  const absent = row('missing', { ttft: null, error: 'client_cancelled' });
  const slow = row('slow', { ttft: 0.5, error: 'Runtime stopped' });
  const zero = row('zero', { ttft: 0 });
  assert.equal(requestOutcome(absent), 'cancelled');
  assert.equal(requestOutcome(slow), 'failed');
  assert.equal(requestOutcome(zero), 'complete');
  assert.deepEqual(
    sortRequests([absent, zero, slow], 'ttft', true).map((x) => x.id),
    ['slow', 'zero', 'missing'],
  );
  assert.deepEqual(
    sortRequests([absent, zero, slow], 'ttft', false).map((x) => x.id),
    ['zero', 'slow', 'missing'],
  );
});
