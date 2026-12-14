import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hfVariants,
  matchesVariantQuery,
  quantization,
} from '../src/variants.ts';

test('keeps a complete sharded build separate from its unsplit namesake', () => {
  const result = hfVariants([
    { name: 'weights.gguf', size: 500 },
    { name: 'weights-00001-of-00002.GGUF', size: 250 },
    { name: 'weights-00002-of-00002.GGUF', size: 250 },
    { name: 'weights-00001-of-00003.gguf', size: 100 },
  ]);
  assert.deepEqual(
    result.map((v) => [v.id, v.complete]),
    [
      ['weights.gguf', true],
      ['weights-00001-of-00002.GGUF', true],
      ['weights-00001-of-00003.gguf', false],
    ],
  );
});

test('label modifiers and folders are hints; a guessed label never controls visibility', () => {
  assert.deepEqual(quantization('UD-Q4_K_XL/weights-extra.gguf'), {
    quant: 'Q4_K',
    suffix: 'XL',
  });
  assert.deepEqual(quantization('weights-UD-IQ4_XS-imatrix.gguf'), {
    quant: 'IQ4',
    suffix: 'XS',
  });
  assert.equal(
    hfVariants([{ name: 'strange.gguf', size: 100 }])[0].label,
    'strange.gguf',
  );
  assert.equal(
    hfVariants([
      { name: 'strange.gguf', size: 100, quantization: 'IQ3_XXS' },
    ])[0].quantSource,
    'header',
  );
});

test('classifies the file, not the MTP directory containing weights', () => {
  const variants = hfVariants([
    { name: 'MTP/Model-Q4_K_M.gguf', size: 400 },
    { name: 'MTP/mtp-Model-Q8_0.gguf', size: 50 },
    { name: 'Model-mmproj-Q8_0.gguf', size: 20, role: 'projector' },
  ]);
  assert.deepEqual(
    variants.map(({ id }) => id),
    ['MTP/Model-Q4_K_M.gguf'],
  );
});

test('finds large builds by model and pasted quant, including header-derived labels', () => {
  const builds = hfVariants([
    {
      name: 'UD-Q4_K_XL/Model-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf',
      size: 400,
    },
    {
      name: 'UD-Q4_K_XL/Model-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf',
      size: 400,
    },
    { name: 'silver-build.gguf', size: 300, quantization: 'IQ4_XS' },
    { name: 'Model-35B-A3B-Q4_K_M.gguf', size: 500 },
  ]);
  assert.deepEqual(
    builds
      .filter((build) => matchesVariantQuery(build, '35B q4-k-xl'))
      .map((build) => build.id),
    ['UD-Q4_K_XL/Model-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf'],
  );
  assert.deepEqual(
    builds
      .filter((build) => matchesVariantQuery(build, 'Silver IQ4_XS'))
      .map((build) => build.id),
    ['silver-build.gguf'],
  );
});

test('standalone DFlash files are not downloadable model variants', () => {
  const names = [
    'dflash-fixture-Q4_K_M.gguf',
    'drafts/DFLASH2_fixture-Q8_0.gguf',
    'fixture-MTP-Q4_K_M.gguf',
  ];
  assert.deepEqual(
    hfVariants(names.map((name) => ({ name, size: 100 }))).map((v) => v.id),
    [names[2]],
  );
});
