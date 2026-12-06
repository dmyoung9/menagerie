import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeShare,
  encodeShare,
  makeDeploymentShare,
  matchingArtifact,
  matchingBuild,
  modelLinks,
  pastedSharePath,
  portableLink,
  sharedFileGroups,
} from '../src/share-links.ts';
import type {
  Artifact,
  Deployment,
  RepositoryManifest,
  Runtime,
} from '../src/types/index.ts';

const revision = 'a'.repeat(40);
const sha = 'b'.repeat(64);
const model: Artifact = {
  id: 'sender-artifact',
  format: 'gguf',
  revision: 1,
  name: 'Example Q4',
  repo: 'samples/Example',
  source_revision: revision,
  sha256: sha,
  local_path: '/private/weights.gguf',
  size_bytes: 4000000000,
  metadata: {
    projector: { name: 'mmproj.gguf', path: '/private/mmproj.gguf' },
  },
};
const runtime: Runtime = {
  id: 'sender-runtime',
  revision: 1,
  engine: 'llama.cpp',
  execution_kind: 'native',
  name: 'Sender workstation',
  executable: '/private/llama-server',
  version: 'b12973',
  capabilities: { flags: ['models-preset'], sha256: 'c'.repeat(64) },
  env: { PRIVATE_VALUE: 'should-never-be-included' },
  managed: {
    recipe_id: 'llama-mainline',
    backend: 'cuda',
    source: 'private-machine',
  },
};
const row: Deployment = {
  name: 'Unicode café',
  id: 'sender-record',
  revision: 2,
  state: 'READY',
  enabled: true,
  alias: 'sender-private-alias',
  artifact_id: model.id,
  runtime_id: runtime.id,
  gpu: 2,
  port: 8201,
  catalog: {},
  raw_args: ['--api-key', 'do-not-copy'],
  config: {
    'ctx-size': 131072,
    temp: 0.4,
    mmproj: '/private/mmproj.gguf',
    'log-file': '/private/log',
    'spec-type': 'draft-mtp',
  },
};
const make = () =>
  makeDeploymentShare(
    row,
    model,
    runtime,
    {
      cpu_count: 12,
      ram_total_mib: 32768,
      gpus: [
        { index: 2, name: 'Private device', total_mib: 12288, used_mib: 4000 },
      ],
    },
    'Linux',
  )!;

test('a deployed model round trips only reviewed, portable fields', () => {
  const share = make();
  const raw = JSON.stringify(share);
  for (const text of [
    'private',
    'sender-record',
    'sender-artifact',
    'sender-runtime',
    'do-not-copy',
    'Private device',
    '8201',
    'used_mib',
    'local_path',
  ])
    assert.ok(!raw.includes(text));
  assert.deepEqual(decodeShare(encodeShare(share)), JSON.parse(raw));
  assert.deepEqual(share.config, {
    'ctx-size': 131072,
    temp: 0.4,
    'spec-type': 'draft-mtp',
  });
  assert.equal(share.model.projector, 'mmproj.gguf');
  assert.equal(share.omitted, true);
  assert.deepEqual(share.sender, {
    os: 'Linux',
    cores: 12,
    ramGiB: 32,
    gpuGiB: [12],
  });
});

test('untrusted payloads fail closed; pasted links contribute only a validated path', () => {
  const raw = (obj: object) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  assert.equal(decodeShare(raw({ ...make(), v: 2 })), undefined);
  assert.equal(
    decodeShare(raw({ ...make(), executable: '/private/engine' })),
    undefined,
  );
  assert.equal(
    decodeShare(
      raw({
        ...make(),
        config: {
          'spec-type': 'draft-model',
          'model-draft': 'an external model',
        },
      }),
    ),
    undefined,
  );
  assert.equal(
    decodeShare(raw({ ...make(), config: { 'ctx-size': 99999999 } })),
    undefined,
  );
  assert.equal(
    decodeShare(raw({ ...make(), config: JSON.parse('{"__proto__":true}') })),
    undefined,
  );
  assert.equal(decodeShare('a'.repeat(6001)), undefined);
  assert.equal(modelLinks('anything/../other'), null);
  assert.equal(modelLinks('https://huggingface.co/samples/Example'), null);
  assert.equal(
    modelLinks('samples/Example', revision)?.huggingFace,
    'https://huggingface.co/samples/Example',
  );
  assert.equal(
    pastedSharePath(
      'http://other.test/#/models/repo/samples/Example?returnTo=deployments',
    ),
    'models/repo/samples/Example?view=about',
  );
  assert.equal(
    pastedSharePath(
      'http://other.test/#/share?deployment=' + encodeShare(make()),
    ),
    'share?deployment=' + encodeShare(make()),
  );
});

test('portable shares have no recipient address and paste into the current app', () => {
  const model = modelLinks('samples/Example', revision)!;
  assert.equal(portableLink(model.path), 'menagerie://open/' + model.path);
  assert.equal(pastedSharePath(portableLink(model.path)), model.path);
  const path = 'share?deployment=' + encodeShare(make());
  assert.equal(pastedSharePath(portableLink(path)), path);
  assert.equal(pastedSharePath('menagerie://elsewhere/' + path), null);
  assert.equal(pastedSharePath('menagerie://name@open/' + path), null);
  assert.equal(pastedSharePath('menagerie://open/settings'), null);
});

test('registry ids are local and neither a look-alike quant nor a different fork counts as a match', () => {
  const spec = make();
  assert.equal(
    matchingArtifact(spec.model, { ...model, id: 'recipient-id' }),
    true,
  );
  assert.equal(
    matchingArtifact(spec.model, { ...model, sha256: 'd'.repeat(64) }),
    false,
  );
  assert.equal(
    matchingArtifact(spec.model, { ...model, source_revision: 'd'.repeat(40) }),
    false,
  );
  assert.equal(
    matchingBuild(spec.runtime, { ...runtime, id: 'recipient-engine' }),
    true,
  );
  assert.equal(
    matchingBuild(spec.runtime, {
      ...runtime,
      capabilities: { flags: ['models-preset'] },
      managed: { recipe_id: 'other-fork', backend: 'cuda' },
    }),
    false,
  );
});

test('pinned manifest selects complete split weights and rejects ambiguous companions', () => {
  const first = 'model-00001-of-00002.gguf';
  const second = 'model-00002-of-00002.gguf';
  const group = (
    id: string,
    kind: 'gguf_split' | 'companion',
    required: string[],
  ) => ({
    name: id,
    id,
    kind,
    required,
    complete: true,
    local_status: {},
    downloaded_count: 0,
    failed_count: 0,
    downloading_count: 0,
  });
  const manifest: RepositoryManifest = {
    repo: 'samples/Example',
    revision,
    files: [{ name: first, sha256: sha, status: 'not_downloaded', size: 123 }],
    groups: [
      group('weights', 'gguf_split', [first, second]),
      group('projector', 'companion', ['folder/mmproj.gguf']),
    ],
  };
  assert.deepEqual(sharedFileGroups(make().model, manifest), [
    'weights',
    'projector',
  ]);
  assert.equal(
    sharedFileGroups(make().model, { ...manifest, revision: 'c'.repeat(40) }),
    null,
  );
  assert.equal(
    sharedFileGroups(make().model, {
      ...manifest,
      groups: [
        ...manifest.groups,
        group('second', 'companion', ['other/mmproj.gguf']),
      ],
    }),
    null,
  );
});
