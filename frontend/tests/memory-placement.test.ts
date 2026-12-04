import assert from 'node:assert/strict';
import test from 'node:test';
import { measuredMemoryPlacement } from '../src/memory-placement.ts';
import type { Deployment } from '../src/types';

const measured: NonNullable<Deployment['runtime_observation']> = {
  residency: 'resident',
  source: 'runtime /models',
  memory: {
    status: 'measured',
    min: { devices: [{ kind: 'host', model: 1 }] },
    max: { devices: [{ kind: 'device', model: 2 }] },
    effective: {
      n_ctx: 232192,
      devices: [
        { kind: 'device', name: 'CUDA0', model: 9, context: 4, compute: 2 },
        { kind: 'device', name: 'CUDA1', model: 5, context: 2 },
        { kind: 'host', name: 'Host', model: 4, context: 0 },
      ],
    },
  },
};

test('placement uses loaded allocations and keeps devices and absent values separate', () => {
  assert.deepEqual(measuredMemoryPlacement(measured), {
    contextTokens: 232192,
    devices: [
      {
        kind: 'device',
        name: 'CUDA0',
        weightsBytes: 9,
        contextBytes: 4,
        computeBytes: 2,
      },
      {
        kind: 'device',
        name: 'CUDA1',
        weightsBytes: 5,
        contextBytes: 2,
        computeBytes: undefined,
      },
      {
        kind: 'host',
        name: 'Host',
        weightsBytes: 4,
        contextBytes: 0,
        computeBytes: undefined,
      },
    ],
  });
});

test('fit estimates and previous allocations are not live placement', () => {
  for (const residency of ['sleeping', 'unloaded', 'loading', 'unknown'])
    assert.equal(
      measuredMemoryPlacement({ ...measured, residency }),
      undefined,
    );
  assert.equal(
    measuredMemoryPlacement({
      ...measured,
      memory: {
        status: 'measured',
        min: { devices: [{ kind: 'device', model: 2 }] },
      },
    }),
    undefined,
  );
  assert.equal(
    measuredMemoryPlacement({
      ...measured,
      memory: {
        status: 'measured',
        effective: {
          devices: [
            { kind: 'device', free: 1, total: 16 },
            { kind: 'host', model: -1, context: '2' },
          ],
        },
      },
    }),
    undefined,
  );
});
