import assert from 'node:assert/strict';
import test from 'node:test';
import { hfVariants, quantization } from '../src/variants.ts';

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
