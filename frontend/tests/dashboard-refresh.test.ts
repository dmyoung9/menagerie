import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationBatch, samePayload } from '../src/lib/dashboard-refresh.ts';

test('a suspended frame retains only the live tail and all refresh signals', () => {
  const batch = operationBatch();
  batch.push({ seq: 1, ts: 1, kind: 'job' });
  batch.push({ seq: 2, ts: 2, kind: 'deployment' });
  for (let seq = 3; seq <= 10000; seq++)
    batch.push({ seq, ts: seq, kind: 'request' });
  const result = batch.drain();
  assert.ok(result.jobs && result.status);
  assert.equal(result.events.length, 200);
  assert.equal(result.events[0].seq, 10000);
  assert.equal(result.events.at(-1)?.seq, 9801);
  assert.deepEqual(batch.drain(), { events: [], jobs: false, status: false });
});

test('refresh compares nested wire data including extra fields and array order', () => {
  const jobs = [{ id: 'a', result: { files: ['one', 'two'] } }];
  const next = structuredClone(jobs);
  assert.ok(samePayload(jobs, next));
  next[0].result.files.reverse();
  assert.ok(!samePayload(jobs, next));
  assert.ok(!samePayload({ extra: null }, { other: null }));
  assert.ok(!samePayload([], {}));
  assert.ok(!samePayload({ ts: 1 }, { ts: 2 }));
});
