import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setupPlacement } from '../src/setup-placement.ts';
import type { Runtime, ServingDeployment } from '../src/types/index.ts';

const engine: Runtime = {
  id: 'engine',
  revision: 1,
  name: 'Example engine',
  engine: 'llama.cpp',
  execution_kind: 'native',
  capabilities: { formats: ['gguf'], flags: ['models-preset'] },
};
const pool = (id: string, state = 'STOPPED'): ServingDeployment =>
  ({
    id,
    revision: 1,
    name: id,
    multi_model: true,
    engine_pool: true,
    runtime_id: 'engine',
    state,
    enabled: true,
    port: 8120,
    members: [],
    member_ids: [],
  }) as ServingDeployment;

test('first model proposes a separate runtime and does not mutate inputs', () => {
  const runtimes = [engine];
  const serving: ServingDeployment[] = [];
  const before = JSON.stringify({ runtimes, serving });
  assert.equal(setupPlacement('gguf', runtimes, serving).placement, 'new');
  assert.equal(setupPlacement('gguf', runtimes, serving).runtimeId, 'engine');
  assert.equal(JSON.stringify({ runtimes, serving }), before);
});
test('reuse prefers an established runtime with equivalent settings', () => {
  assert.equal(
    setupPlacement('gguf', [engine], [pool('one')]).placement,
    'pool:one',
  );
  assert.equal(
    setupPlacement(
      'gguf',
      [engine],
      [pool('one'), { ...pool('two'), member_ids: ['member'] }],
    ).placement,
    'pool:two',
  );
  assert.equal(
    setupPlacement(
      'gguf',
      [engine],
      [
        { ...pool('one'), gpu: 0 },
        { ...pool('two'), gpu: 1 },
      ],
    ).placement,
    '',
  );
  assert.equal(
    setupPlacement(
      'gguf',
      [engine],
      [pool('running', 'READY'), pool('stopped')],
    ).placement,
    'pool:stopped',
  );
  for (const state of [
    'READY',
    'STARTING',
    'LOADING',
    'STOPPING',
    'DEGRADED',
    'FAILED',
  ]) {
    assert.equal(
      setupPlacement('gguf', [engine], [pool('busy', state)]).placement,
      state === 'FAILED' ? 'new' : '',
    );
  }
  assert.equal(
    setupPlacement('gguf', [engine], [{ ...pool('off'), enabled: false }])
      .placement,
    'new',
  );
  assert.equal(
    setupPlacement(
      'gguf',
      [engine],
      [{ ...pool('pending'), changes_pending: true }],
    ).placement,
    'new',
  );
  assert.equal(
    setupPlacement('safetensors', [engine], [pool('wrong')]).pools.length,
    0,
  );
});
test('multiple engines require a choice and reserved pool ports are not suggested', () => {
  const result = setupPlacement(
    'gguf',
    [engine, { ...engine, id: 'other' }],
    [pool('loaded', 'READY')],
  );
  assert.equal(result.runtimeId, '');
  assert.equal(result.port, 8121);
});
