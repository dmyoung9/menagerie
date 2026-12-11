import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installedWeightFit,
  projectorForBuild,
  recommendVariant,
  variantBudget,
} from '../src/variant-fit.ts';
import { hfVariants } from '../src/variants.ts';

const gib = 1024 ** 3;
test('uses one recent GPU, respects the policy margin, and never pools VRAM or RAM', () => {
  const host = {
    ts: 100,
    ram_available_mib: 80000,
    gpus: [
      { index: 0, name: 'Busier GPU', total_mib: 32768, free_mib: 4096 },
      { index: 1, name: 'Freer GPU', total_mib: 16384, free_mib: 12288 },
    ],
  };
  const result = variantBudget(host, 2048, 2, 102000);
  assert.equal(result?.gpu, 'Freer GPU');
  assert.equal(result?.free, 12288);
  assert.equal(result?.reserved, 3892);
  assert.equal(variantBudget(host, 2048, 2, 150000), null);
  assert.equal(variantBudget({ ...host, gpus: [] }, 2048, 2, 102000), null);
  assert.equal(variantBudget({ ...host, stale: true }, 2048, 2, 102000), null);
});

test('ranks by real file size, counts shards and projector, and excludes incomplete and uncertain builds', () => {
  const large = 'model-Q8_0.gguf';
  const split = 'model-Q6_K-00001-of-00002.gguf';
  const variants = hfVariants([
    { name: large, size: 8 * gib },
    { name: split, size: 4 * gib },
    { name: 'model-Q6_K-00002-of-00002.gguf', size: 4.25 * gib },
    { name: 'model-Q5_K-00001-of-00002.gguf', size: 8 * gib },
    { name: 'unknown-size.gguf', size: null },
    { name: 'model-custom.gguf', size: 6.5 * gib },
  ]);
  const projectors = [
    {
      name: 'big-mmproj.gguf',
      size: 1.5 * gib,
      matched_weights: [large, split],
    },
    {
      name: 'small-mmproj.gguf',
      size: gib / 2,
      matched_weights: ['model-custom.gguf'],
    },
  ];
  assert.deepEqual(recommendVariant(variants, projectors, 9 * gib).candidate, {
    id: 'model-custom.gguf',
    bytes: 6.5 * gib,
    companionBytes: gib / 2,
  });
  assert.equal(
    recommendVariant(variants, projectors, 10 * gib).candidate?.id,
    split,
  );
  assert.equal(
    recommendVariant(variants, projectors, gib).candidate,
    undefined,
  );
  assert.equal(
    recommendVariant(
      variants,
      [{ name: 'unknown.gguf', kind: 'projector-candidate', size: gib }],
      20 * gib,
    ).evaluated,
    0,
  );
});

test('ambiguous matching projectors stay manual and are budgeted conservatively', () => {
  const id = 'model-Q4_K_M.gguf';
  const variants = hfVariants([{ name: id, size: 7 * gib }]);
  const projectors = [1, 2].map((n) => ({
    name: `projector-${n}.gguf`,
    size: n * gib,
    matched_weights: [id],
  }));
  assert.equal(projectorForBuild(projectors, id).recommended, undefined);
  assert.equal(
    recommendVariant(variants, projectors, 8 * gib).candidate,
    undefined,
  );
  assert.equal(
    recommendVariant(variants, projectors, 9 * gib).candidate?.companionBytes,
    2 * gib,
  );
});

test('installed GGUF estimates use current memory and account for companion projectors', () => {
  const model = {
    id: 'model',
    revision: 1,
    name: 'Example-Q4_K',
    size_bytes: 8 * gib,
    format: 'gguf',
    companion_files: [
      {
        name: 'projector.gguf',
        role: 'projector',
        size_bytes: 2 * gib,
        status: 'downloaded',
      },
      {
        name: 'draft.gguf',
        role: 'draft-head',
        size_bytes: 8 * gib,
        status: 'downloaded',
      },
    ],
  };
  const host = {
    ts: 100,
    ram_total_mib: 32768,
    ram_available_mib: 24000,
    gpus: [{ index: 0, name: 'GPU', total_mib: 16384, free_mib: 12288 }],
  };
  const options = { now: 100000, partialOffloadSupported: true };
  const result = installedWeightFit(model, host, options);
  assert.equal(result.kind, 'offload');
  assert.equal(result.bytes, 10 * gib);
  assert.equal(
    installedWeightFit({ ...model, companion_files: [] }, host, options).kind,
    'fits',
  );
  assert.equal(
    installedWeightFit(
      { ...model, storage_missing: ['weights'] },
      host,
      options,
    ).kind,
    'unknown',
  );
  assert.equal(
    installedWeightFit({ ...model, format: 'safetensors' }, host, options).kind,
    'not-applicable',
  );
});
