import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setupAdvice,
  contextTarget,
  contextBudget,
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

test('context guidance budgets the selected device, companions and concurrent slots without guessing missing placement', () => {
  const preview = {
    key: '0',
    name: 'test',
    gpu: 0,
    estimate: {
      kv_bytes_per_token: 131072,
      kv_mib: null,
      file_size_bytes: 4096 * 2 ** 20,
      peak_mib: null,
      ram_mib: null,
      basis: 'derived' as const,
      sample_count: 0,
      provenance: 'fixture',
      profile_hash: 'fixture',
    },
  };
  const gpu = { name: 'sample', index: 0, total_mib: 8192, free_mib: 8192 };
  const plan: DraftPlan = {
    model: {
      id: 'm',
      name: 'sample',
      revision: 1,
      format: 'gguf',
      architecture: 'sample',
      metadata: {
        'sample.context_length': 131072,
        projector: { name: 'vision', path: 'fixture.gguf' },
      },
      companion_files: [
        { name: 'vision', status: 'downloaded', size_bytes: 512 * 2 ** 20 },
      ],
    },
    config: { mmproj: 'fixture.gguf' },
    slots: 2,
    schema: { 'ctx-size': { min: 512 } },
    host: {
      ts: 100,
      gpus: [gpu, { ...gpu, index: 1, free_mib: 16384, total_mib: 16384 }],
    },
    preview,
    budget: {
      members: [preview],
      gpus: [
        {
          ...gpu,
          headroom_mib: 1024,
          used_mib: 0,
          draft_mib: null,
          remaining_mib: null,
          status: 'unavailable',
        },
      ],
      ram_available_mib: null,
      ram_headroom_mib: 2048,
      ram_draft_mib: null,
      ram_remaining_mib: null,
    },
  };
  assert.equal(contextBudget(plan, 100000)?.target, 5120);
  assert.equal(contextBudget({ ...plan, config: {} }, 100000)?.target, 7168);
  assert.equal(
    contextBudget({ ...plan, config: { mmproj: 'unknown' } }, 100000),
    undefined,
  );
  assert.equal(
    contextBudget({ ...plan, config: { 'gpu-layers': 4 } }, 100000),
    undefined,
  );
  assert.equal(contextBudget(plan, 115000), undefined);
});
