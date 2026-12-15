import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setupAdvice,
  contextTarget,
  type DraftPlan,
} from '../src/setup-plan.ts';

test('memory advice distinguishes experts from layers and compares the configured KV precision', () => {
  const plan: DraftPlan = {
    slots: 2,
    config: {},
    schema: {
      'ctx-size': { max: 65536 },
      'gpu-layers': {},
      'cpu-moe': {},
      'ubatch-size': { default: 512 },
      'cache-type-k': { choices: ['q8_0'], default: 'f16' },
      'cache-type-v': { choices: ['q8_0'], default: 'f16' },
    },
    model: {
      id: 'm',
      revision: 1,
      name: 'sample',
      format: 'gguf',
      architecture: 'example',
      metadata: { 'example.expert_count': 8 },
    },
    host: {
      ts: 100,
      ram_available_mib: 16000,
      gpus: [{ name: 'gpu', index: 0, free_mib: 8000, total_mib: 12000 }],
    },
    preview: {
      name: 'sample',
      key: '0',
      gpu: 0,
      estimate: {
        basis: 'derived',
        kv_mib: 4096,
        file_size_bytes: 6 * 2 ** 30,
        peak_mib: null,
        ram_mib: null,
        sample_count: 0,
        provenance: 'fixture',
        profile_hash: 'sample',
      },
    },
  };
  assert.equal(contextTarget(plan, 262144), 32768);
  const notes = setupAdvice(plan, 100000).join(' ');
  assert.match(notes, /experts to RAM/);
  assert.match(notes, /2176 MiB/);
  assert.match(notes, /physical batch of 128/);
  assert.doesNotMatch(setupAdvice(plan, 150000).join(' '), /2176 MiB/);
  const dense = setupAdvice(
    { ...plan, model: undefined, config: { 'cache-type-k': 'q4_0' } },
    100000,
  ).join(' ');
  assert.match(dense, /fewer GPU layers/);
  assert.doesNotMatch(dense, /experts|2176 MiB/);
});
