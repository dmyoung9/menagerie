import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  repositoryProjectorDependencies,
  repositoryWeightFit,
} from '../src/variant-fit.ts';
import type { GroupRow } from '../src/repository-model.ts';

const gib = 1024 ** 3;
const host = {
  ts: 100,
  gpus: [{ index: 0, name: 'GPU', total_mib: 16384, free_mib: 8192 }],
  ram_total_mib: 16384,
  ram_available_mib: 10240,
};
const local = { now: 100_000, partialOffloadSupported: true };

function row(
  name: string,
  size: number | null,
  type: GroupRow['type'] = 'Model weights',
) {
  return {
    id: name,
    type,
    complete: true,
    size,
    files: [{ name, size, status: 'not_downloaded' }],
  };
}

test('repository fit uses the picker VRAM budget and conservatively reserves one projector', () => {
  const weights = row('model-Q4.gguf', 5.5 * gib);
  const fixtures = [
    row('mmproj-Q8.gguf', gib, 'Projector candidate'),
    row('mmproj-Q4.gguf', gib / 2, 'Projector candidate'),
    row('mtp-model.gguf', 4 * gib, 'Drafting head candidate'),
    weights,
  ];
  const deps = repositoryProjectorDependencies(fixtures);
  assert.equal(repositoryWeightFit(weights, [], host, local).kind, 'fits');
  const estimate = repositoryWeightFit(weights, deps, host, local);
  assert.equal(estimate.kind, 'offload');
  assert.equal(estimate.companionBytes, gib);
  assert.equal(estimate.bytes, 6.5 * gib);
  assert.equal(
    estimate.vramBudgetBytes,
    (8192 - Math.ceil(1024 + 8192 * 0.15)) * 1024 ** 2,
  );
  assert.equal(
    repositoryWeightFit(weights, [], host, { ...local, gpuHeadroomMiB: 4096 })
      .kind,
    'offload',
  );
  assert.equal(
    repositoryWeightFit(weights, deps, host, {
      ...local,
      ramHeadroomMiB: 10 * 1024,
    }).kind,
    'exceeds',
  );
  assert.equal(
    repositoryWeightFit(weights, deps, host, {
      ...local,
      partialOffloadSupported: false,
    }).kind,
    'exceeds',
  );
  assert.equal(
    repositoryWeightFit(fixtures[0], deps, host, local).kind,
    'not-applicable',
  );
  assert.equal(
    repositoryWeightFit(fixtures[2], deps, host, local).kind,
    'not-applicable',
  );
});

test('partial offload requires known support and credible available RAM', () => {
  const weights = row('model-Q6.gguf', 8 * gib);
  assert.equal(
    repositoryWeightFit(weights, [], host, { now: local.now }).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(
      weights,
      [],
      { ...host, ram_available_mib: null },
      local,
    ).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(weights, [], { ...host, ram_total_mib: 5 }, local).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(row('large.gguf', 12 * gib), [], host, local).kind,
    'exceeds',
  );
  assert.equal(
    repositoryWeightFit(
      weights,
      [{ name: 'mmproj.gguf', size: 6 * gib }],
      host,
      local,
    ).kind,
    'exceeds',
  );
});

test('unknown data remains explicit and split weights are estimated as one group', () => {
  const first = row('model-00001-of-00002.gguf', 4 * gib);
  const second = row('model-00002-of-00002.gguf', 4 * gib);
  const split = {
    ...first,
    size: 8 * gib,
    files: [...first.files, ...second.files],
  };
  assert.equal(repositoryWeightFit(split, [], host, local).kind, 'offload');
  assert.equal(
    repositoryWeightFit({ ...split, complete: false }, [], host, local).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(row('unknown.gguf', null), [], host, local).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(
      first,
      [{ name: 'mmproj.gguf', size: null }],
      host,
      local,
    ).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(first, [], host, { ...local, now: 200_000 }).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(first, [], { ...host, pressure: true }, local).kind,
    'unknown',
  );
  assert.equal(
    repositoryWeightFit(row('model.safetensors', 8 * gib), [], host, local)
      .kind,
    'not-applicable',
  );
});
