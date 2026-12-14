import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deploymentModelDownloadScope } from '../src/lib/model-downloads.ts';
import type { Artifact, Job, OperationEvent } from '../src/types/index.ts';

const revision = 'a'.repeat(40);
const repo = 'test/site-GGUF';
const filename = 'variants/Model-Q6_K.gguf';
const artifact: Artifact = {
  id: 'weights',
  name: 'Model',
  revision: 2,
  format: 'gguf',
  repo,
  source_revision: revision,
  weight_files: [filename],
};
const deployment = { artifact_id: artifact.id };
const batch: Job = {
  id: 'batch',
  name: 'Download model files',
  operation: 'download_files',
  repo,
  revision: 3,
  created_at: 1,
  state: 'SUCCEEDED',
  result: { files: [{ name: filename, status: 'downloaded' }] },
};
function event(data: Record<string, unknown> = {}): OperationEvent {
  return {
    seq: 9,
    ts: 2,
    kind: 'job',
    data: {
      id: batch.id,
      operation_id: batch.id,
      operation: batch.operation,
      state: batch.state,
      repo,
      revision,
      ...data,
    },
  };
}

test('joins a pinned file-acquisition event to its recorded job filenames', () => {
  const download = event();
  assert.deepEqual(
    deploymentModelDownloadScope(deployment, [artifact], [batch], [download]),
    { jobs: [batch], events: [download] },
  );
});

test('scopes retained file events and explicitly linked regular downloads independently', () => {
  const download = event({ file_names: [filename] });
  const linked: Job = {
    ...batch,
    id: 'linked',
    operation: 'download',
    result: { id: artifact.id },
  };
  assert.deepEqual(
    deploymentModelDownloadScope(deployment, [artifact], [linked], [download]),
    { jobs: [linked], events: [download] },
  );
});

test('excludes unrelated quants and revisions, repository-only rows and unpinned jobs', () => {
  const scope = (job?: Job, step?: OperationEvent) =>
    deploymentModelDownloadScope(
      deployment,
      [artifact],
      job ? [job] : [],
      step ? [step] : [],
    );
  const empty = { jobs: [], events: [] };
  assert.deepEqual(scope(batch, event({ revision: 'b'.repeat(40) })), empty);
  assert.deepEqual(scope(batch, event({ revision: 'main' })), empty);
  assert.deepEqual(scope(batch, event({ repo: 'test/other' })), empty);
  assert.deepEqual(scope(batch, undefined), empty);
  assert.deepEqual(scope(undefined, event()), empty);
  assert.deepEqual(
    scope(undefined, event({ file_names: ['Model-Q6_K.gguf'] })),
    empty,
  );
  assert.deepEqual(
    scope(undefined, event({ file_names: ['variants/Model-Q4_K.gguf'] })),
    empty,
  );
  assert.deepEqual(
    scope(undefined, event({ selected: ['gguf-opaque.gguf'] })),
    empty,
  );
  assert.deepEqual(
    scope(batch, { ...event(), kind: 'model_storage_removed' }),
    empty,
  );
});
