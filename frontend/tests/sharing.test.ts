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
import {
  acquireSharedDeployment,
  sharedFilePlan,
  verifiedFiles,
} from '../src/shared-acquisition.ts';
import type { Decoder } from '../src/decode.ts';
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

test('a new portable managed build keeps the source but never serializes an install URL', () => {
  const source = {
    ...runtime,
    managed: { ...runtime.managed, source: 'prism' },
  };
  const link = makeDeploymentShare(row, model, source, {})!;
  assert.equal(link.v, 2);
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

function importFixture() {
  const shared = makeDeploymentShare(
    row,
    model,
    {
      ...runtime,
      managed: { ...runtime.managed, source: 'prism' },
    },
    {},
  )!;
  const files = [
    { name: 'gguf/model-00001-of-00002.gguf', sha256: sha, size: 10 },
    { name: 'gguf/model-00002-of-00002.gguf', sha256: 'c'.repeat(64), size: 9 },
    { name: 'vision/mmproj.gguf', sha256: 'd'.repeat(64), size: 2 },
  ];
  const group = (
    id: string,
    kind: 'gguf_split' | 'companion',
    names: string[],
  ) => ({
    id,
    kind,
    required: names,
    name: id,
    complete: true,
    local_status: {},
    downloaded_count: 0,
    failed_count: 0,
    downloading_count: 0,
  });
  const groups = [
    group(
      'quant-q4',
      'gguf_split',
      files.slice(0, 2).map((file) => file.name),
    ),
    group('vision', 'companion', [files[2].name]),
  ];
  const localPath = (name: string) =>
    'C:\\cache\\' + name.replaceAll('/', '\\');
  const manifest = (downloaded: boolean): RepositoryManifest => ({
    repo: shared.model.repo,
    revision: shared.model.revision,
    groups,
    files: files.map((file) => ({
      ...file,
      status: downloaded ? 'downloaded' : 'not_downloaded',
      ...(downloaded ? { local_path: localPath(file.name) } : {}),
    })),
  });
  const records = files.map((file, i) => ({
    ...file,
    repo: shared.model.repo,
    source_revision: shared.model.revision,
    status: 'downloaded',
    role: i === 2 ? 'projector' : null,
    local_path: localPath(file.name),
  }));
  return { shared, manifest, records };
}

test('exact import queues only the trusted engine identity and complete pinned groups', async () => {
  const f = importFixture();
  const readyEngine: Runtime = {
    ...runtime,
    id: 'recipient-engine',
    trust: true,
    managed: { source: 'prism', recipe_id: 'windows-recipe', backend: 'cuda' },
    capabilities: { flags: ['models-preset'], formats: ['gguf'] },
  };
  const jobs = ['engine', 'weights'].map((id) => ({
    id,
    state: 'SUCCEEDED',
    revision: 1,
    name: id,
    created_at: 1,
  }));
  const writes: [string, unknown][] = [];
  let installed = false;
  let downloaded = false;
  const read = <T>(
    path: string,
    decoder: Decoder<T>,
    body?: unknown,
  ): Promise<T> => {
    let result: unknown;
    switch (path) {
      case '/api/registry/runtimes':
        result = installed ? [readyEngine] : [];
        break;
      case '/api/downloads/manifest':
        result = f.manifest(downloaded);
        break;
      case '/api/registry/jobs':
        result = jobs;
        break;
      case '/api/models':
        result = downloaded
          ? [{ ...model, local_path: f.records[0].local_path }]
          : [];
        break;
      case '/api/registry/downloaded_files':
        result = f.records;
        break;
      case '/api/engines/install-shared':
        writes.push([path, body]);
        installed = true;
        result = jobs[0];
        break;
      case '/api/downloads/files':
        writes.push([path, body]);
        downloaded = true;
        result = jobs[1];
        break;
      default:
        throw new Error('Unexpected ' + path);
    }
    return Promise.resolve(decoder(result));
  };
  const result = await acquireSharedDeployment(
    f.shared,
    read,
    () => {},
    () => {},
  );
  assert.equal(result.runtime.id, readyEngine.id);
  assert.equal(result.projector, f.records[2].local_path);
  assert.deepEqual(writes, [
    [
      '/api/engines/install-shared',
      {
        source: 'prism',
        recipe: 'llama-mainline',
        version: 'b12973',
        backend: 'cuda',
      },
    ],
    [
      '/api/downloads/files',
      {
        repo: f.shared.model.repo,
        revision,
        selected: ['quant-q4', 'vision'],
        verify_local: true,
      },
    ],
  ]);
  writes.length = 0;
  await acquireSharedDeployment(
    f.shared,
    read,
    () => {},
    () => {},
  );
  assert.deepEqual(writes, []);
});

test('missing shard, foreign revision or mismatched projector checksum blocks import', () => {
  const f = importFixture();
  const original = f.manifest(true);
  const plan = sharedFilePlan(f.shared.model, original);
  assert.throws(
    () =>
      verifiedFiles(
        plan,
        original,
        f.records.filter((_, i) => i !== 1),
      ),
    /not verified/,
  );
  assert.throws(
    () =>
      verifiedFiles(plan, { ...original, revision: 'f'.repeat(40) }, f.records),
    /revision changed/,
  );
  assert.throws(
    () =>
      verifiedFiles(
        plan,
        original,
        f.records.map((r, i) => (i === 2 ? { ...r, sha256: sha } : r)),
      ),
    /not verified/,
  );
  assert.throws(
    () =>
      verifiedFiles(
        plan,
        original,
        f.records.map((r, i) => (i === 2 ? { ...r, role: null } : r)),
      ),
    /not a recognized projector/,
  );
});

test('same-repository pinned MTP head round trips without its sender path', () => {
  const f = importFixture();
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
  assert.equal(link.v, 2);
  assert.deepEqual(link.model.draft, {
    path: relative,
    sha256: digest,
    flag: 'spec-draft-model',
  });
  assert.equal(link.config['spec-type'], 'draft-mtp');
  assert.equal(link.config['draft-max'], 4);
  assert.equal(JSON.stringify(link).includes(path), false);
  assert.equal(decodeShare(encodeShare(link))?.model.draft?.sha256, digest);
  const manifest = f.manifest(false);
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
