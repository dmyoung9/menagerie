import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeShare,
  encodeShare,
  makeDeploymentShare,
  matchingArtifact,
  matchingBuild,
  modelLinks,
  portableLink,
  parsePortableLink,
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
    projector: { name: 'folder/mmproj.gguf', path: '/private/mmproj.gguf' },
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
  assert.equal(share.model.projector_path, 'folder/mmproj.gguf');
  assert.equal(share.omitted, true);
  assert.deepEqual(share.sender, {
    os: 'Linux',
    cores: 12,
    ramGiB: 32,
    gpuGiB: [12],
  });
});

test('untrusted share payloads fail closed', () => {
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
});

test('portable shares contain no recipient address', () => {
  const model = modelLinks('samples/Example', revision)!;
  const base = 'https://dmyoung9.github.io/menagerie/#';
  assert.equal(
    portableLink(model.path),
    base + 'm/samples/Example/' + revision,
  );
  const path = 'share?deployment=' + encodeShare(make());
  for (const route of [model.path, modelLinks('samples/Example')!.path, path]) {
    const legacy = 'menagerie://open/' + route;
    assert.equal(parsePortableLink(portableLink(route))?.uri, legacy);
    assert.equal(parsePortableLink(legacy)?.path, route);
  }
  for (const bad of [
    'https://elsewhere.example/#m/a/b',
    base + 'm/a/b/bad',
    base + 'm/a/b?view=about',
    base + 'd/invalid',
    base + 'd/' + 'a'.repeat(6001),
    'menagerie://open/settings',
    'menagerie://open/' + model.path + '&returnTo=evil',
  ]) {
    assert.equal(parsePortableLink(bad), undefined);
  }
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
    sharedFileGroups(
      { ...make().model, projector_path: undefined, projector: 'mmproj.gguf' },
      {
        ...manifest,
        groups: [
          ...manifest.groups,
          group('second', 'companion', ['other/mmproj.gguf']),
        ],
      },
    ),
    null,
  );
});

test('a new portable managed build keeps the source but never serializes an install URL', () => {
  const source = {
    ...runtime,
    managed: { ...runtime.managed, source: 'prism' },
  };
  const link = makeDeploymentShare(row, model, source, {})!;
  assert.equal(link.v, 3);
  assert.equal(link.runtime.source, 'prism');
  assert.deepEqual(
    decodeShare(encodeShare(link)),
    JSON.parse(JSON.stringify(link)),
  );
  assert.equal(
    matchingBuild(link.runtime, {
      ...source,
      capabilities: { flags: ['models-preset'], sha256: 'f'.repeat(64) },
      managed: {
        source: 'prism',
        backend: 'cuda',
        recipe_id: 'windows-fingerprint',
      },
    }),
    true,
  );
  assert.equal(
    matchingBuild(link.runtime, {
      ...source,
      capabilities: { flags: ['models-preset'] },
      managed: { source: 'llama.cpp', backend: 'cuda' },
    }),
    false,
  );
});

test('same-repository pinned MTP head round trips without its sender path', () => {
  const digest = 'e'.repeat(64);
  const relative = 'speculation/draft.gguf';
  const path = '/private/sender/head.gguf';
  const link = makeDeploymentShare(
    {
      ...row,
      config: { ...row.config, 'spec-draft-model': path, 'draft-max': 4 },
    },
    {
      ...model,
      metadata: {
        ...model.metadata,
        draft_head: { name: relative, path, sha256: digest },
      },
    },
    runtime,
    {},
  )!;
  assert.equal(link.v, 3);
  assert.deepEqual(link.model.draft, {
    path: relative,
    sha256: digest,
    flag: 'spec-draft-model',
  });
  assert.equal(link.config['spec-type'], 'draft-mtp');
  assert.equal(link.config['draft-max'], 4);
  assert.equal(JSON.stringify(link).includes(path), false);
  assert.equal(decodeShare(encodeShare(link))?.model.draft?.sha256, digest);
  const group = (
    id: string,
    kind: 'gguf_split' | 'companion',
    required: string[],
  ) => ({
    id,
    name: id,
    kind,
    required,
    complete: true,
    local_status: {},
    downloaded_count: 0,
    failed_count: 0,
    downloading_count: 0,
  });
  const manifest: RepositoryManifest = {
    repo: link.model.repo,
    revision,
    files: [
      { name: 'first.gguf', sha256: sha, size: 10, status: 'not_downloaded' },
    ],
    groups: [
      group('quant-q4', 'gguf_split', ['first.gguf', 'second.gguf']),
      group('vision', 'companion', ['folder/mmproj.gguf']),
    ],
  };
  manifest.files.push({
    name: relative,
    size: 10,
    sha256: digest,
    status: 'not_downloaded',
  });
  manifest.groups.push({
    ...manifest.groups[1],
    id: 'draft',
    required: [relative],
  });
  assert.deepEqual(sharedFileGroups(link.model, manifest), [
    'quant-q4',
    'vision',
    'draft',
  ]);
  assert.equal(
    sharedFileGroups(
      { ...link.model, draft: { ...link.model.draft!, sha256: sha } },
      manifest,
    ),
    null,
  );
  const omitted = makeDeploymentShare(
    { ...row, config: { ...row.config, 'model-draft': path } },
    model,
    runtime,
    {},
  )!;
  assert.equal(omitted.model.draft, undefined);
  assert.equal(omitted.config['spec-type'], undefined);
  assert.equal(omitted.omitted, true);
});

test('shares the explicit output limit and downloaded projector without unrelated catalog data', () => {
  const link = makeDeploymentShare(
    {
      ...row,
      catalog: { model: { limit: { output: 2048 } } },
      config: { mmproj: '/private/alternate.gguf' },
    },
    model,
    runtime,
    {},
    undefined,
    'vision/alternate.gguf',
  )!;
  assert.equal(link.model.projector_path, 'vision/alternate.gguf');
  assert.equal(link.max_output_tokens, 2048);
  assert.deepEqual(link.config, {});
  assert.ok(!JSON.stringify(link).includes('/private/alternate.gguf'));
  assert.equal(decodeShare(encodeShare(link))?.max_output_tokens, 2048);
});

test('custom repository shares use only an already registered matching repo', () => {
  const custom = {
    ...runtime,
    fork_url: 'https://github.com/Example/Fork.git',
    version: 'v1.3.0',
    managed: undefined,
  };
  const spec = make();
  const ref = {
    ...spec.runtime,
    source: undefined,
    backend: undefined,
    repository: 'example/fork',
    version: 'v1.2.0',
  };
  assert.equal(matchingBuild(ref, custom, 'newer'), true);
  assert.equal(
    matchingBuild(ref, { ...custom, version: 'v1.1.0' }, 'older'),
    true,
  );
  assert.equal(
    matchingBuild(
      ref,
      { ...custom, fork_url: 'https://github.com/Other/Fork' },
      'newer',
    ),
    false,
  );
  assert.equal(
    decodeShare(encodeShare({ ...spec, v: 3, runtime: ref }))?.runtime
      .repository,
    'example/fork',
  );
});
