import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expertCaptureModel } from '../src/expert-capture-model.ts';
import type { Artifact } from '../src/types/index.ts';

test('hybrid routing is offered only when runtime and full GGUF layout match', () => {
  const artifact: Artifact = {
    id: 'weights',
    revision: 1,
    format: 'gguf',
    name: 'Example hybrid',
    architecture: 'lfm2moe',
    metadata: {
      'lfm2moe.block_count': 24,
      'lfm2moe.leading_dense_block_count': 2,
      'lfm2moe.expert_count': 32,
      'lfm2moe.expert_used_count': 4,
    },
  };
  assert.equal(expertCaptureModel(artifact), false);
  const flags = ['menagerie-expert-lfm2moe'];
  assert.equal(expertCaptureModel(artifact, flags), true);
  assert.equal(
    expertCaptureModel({ ...artifact, architecture: 'dense' }, flags),
    false,
  );
  assert.equal(
    expertCaptureModel(
      {
        ...artifact,
        metadata: {
          ...artifact.metadata,
          'lfm2moe.leading_dense_block_count': 0,
        },
      },
      flags,
    ),
    false,
  );
});
