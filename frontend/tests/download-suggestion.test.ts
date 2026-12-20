import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGroupRows, summaryFor } from '../src/repository-model.ts';
import {
  chooseDownloadBundle,
  companionRepository,
} from '../src/download-suggestion.ts';
import type {
  ManifestFile,
  ManifestGroup,
  Runtime,
  RepositoryManifest,
} from '../src/types/index.ts';

const gib = 2 ** 30;
const host = {
  ts: 100,
  gpus: [{ index: 0, name: 'GPU', total_mib: 16000, free_mib: 10000 }],
  ram_total_mib: 16000,
  ram_available_mib: 13000,
  disk_free_gib: 12,
};
const llama: Runtime = {
  revision: 1,
  id: 'llama',
  engine: 'llama.cpp',
  name: 'llama.cpp',
  capabilities: {
    formats: ['gguf'],
    version: 'b13171',
    schema: {
      mmproj: { type: 'string', label: 'Projector' },
      'spec-draft-model': { type: 'string', label: 'Draft' },
    },
  },
};
const vllm: Runtime = {
  revision: 1,
  id: 'vllm',
  name: 'vLLM',
  engine: 'vllm',
  capabilities: { formats: ['safetensors'] },
};
const file = (
  name: string,
  size = gib,
  props: Partial<ManifestFile> = {},
): ManifestFile => ({ name, size, status: 'not_downloaded', ...props });
const group = (
  id: string,
  required: string[],
  kind: ManifestGroup['kind'] = 'standalone',
  complete = true,
): ManifestGroup => ({
  id,
  name: id,
  required,
  kind,
  complete,
  local_status: {},
  downloaded_count: 0,
  failed_count: 0,
  downloading_count: 0,
});
const manifest = (
  files: ManifestFile[],
  groups: ManifestGroup[],
  dependencies?: RepositoryManifest['dependencies'],
): RepositoryManifest => ({
  repo: 'demo/model',
  revision: 'c'.repeat(40),
  files,
  groups,
  dependencies,
});
const suggest = (
  m: RepositoryManifest,
  card = '',
  runtimes = [llama],
  other = host,
) =>
  chooseDownloadBundle({
    manifest: m,
    rows: buildGroupRows(m),
    card,
    runtimes,
    host: other,
    now: 100000,
  });
const w1 = 'variant-a/model-Q4_K_M-00001-of-00002.gguf';

test('a helper packing must match the exact card, device, inventory and live budget', () => {
  const names = ['sample-Q4_K_M.gguf', 'sample-Q8_0.gguf'];
  const m = manifest(
    names.map((n, i) => file(n, (i + 1) * gib)),
    names.map((n) => group(n, [n])),
  );
  const card = 'On NVIDIA cards we prefer Q4_K_M.';
  const options = {
    manifest: m,
    rows: buildGroupRows(m),
    runtimes: [llama],
    card,
    host: { ...host, gpus: [{ ...host.gpus[0], name: 'NVIDIA GPU' }] },
    now: 100000,
    packings: [
      {
        device: 'NVIDIA',
        hint: {
          key: 'quant' as const,
          value: 'Q4_K_M',
          quote: card,
          source_url:
            'https://huggingface.co/demo/model/blob/' +
            m.revision +
            '/README.md',
        },
      },
    ],
  };
  assert.deepEqual(chooseDownloadBundle(options)?.groups, [names[0]]);
  assert.deepEqual(
    chooseDownloadBundle({ ...options, card: 'No packing recommendation.' })
      ?.groups,
    [names[1]],
  );
  assert.deepEqual(chooseDownloadBundle({ ...options, host })?.groups, [
    names[1],
  ]);
  assert.equal(chooseDownloadBundle({ ...options, now: 150000 }), undefined);
});

test('a complete draft or adapter snapshot is not a standalone deployment', () => {
  for (const [tag, names] of [
    ['draft-model', ['config.json', 'model.safetensors']],
    ['lora', ['adapter_config.json', 'adapter_model.safetensors']],
  ] as const) {
    const m = manifest(
      names.map((n) => file(n)),
      [group('snapshot', [...names], 'safetensors')],
    );
    m.tags = tag === 'lora' ? ['peft', tag] : [tag];
    assert.match(companionRepository(m)!, /draft model|adapter/);
    assert.equal(suggest(m, '', [vllm]), undefined);
  }
  const m = manifest(
    [file('model.gguf')],
    [group('model.gguf', ['model.gguf'])],
  );
  m.tags = ['speculative-decoding', 'lora'];
  assert.deepEqual(suggest(m)?.groups, ['model.gguf']);
});

test('rank a device-specific packing and integrated head, budget image input separately', () => {
  const packs = ['PTQ1_0', 'PQ2_0', 'Q2_0'].flatMap((q) => [
    `example-${q}.gguf`,
    `example-${q}-mtp.gguf`,
  ]);
  const images = ['example-mmproj-BF16.gguf', 'example-mmproj-Q8_0.gguf'];
  const names = [...packs, ...images];
  const m = manifest(
    names.map((name, i) =>
      file(name, [3, 3.2, 4, 4.2, 5, 5.2, 1, 0.5][i] * gib),
    ),
    names.map((name) => group(name, [name])),
    images.map((name) => ({
      ...dep(name, 'projector', packs),
      modalities: ['input_image'],
    })),
  );
  const card = [
    'The MTP variants include a draft head that speeds up decode on NVIDIA GPUs.',
    '**PTQ1_0** is the pick on NVIDIA GPUs. PQ2_0 is ahead on some prompts.',
    'Runs on stock llama.cpp: `Q2_0`; `PTQ1_0` is under review.',
    '`PTQ1_0` and `PQ2_0` need the kernels in the',
    '[PrismML-Eng/llama.cpp](https://example.test) fork. Stock llama.cpp rejects them.',
    '`Q2_0` runs on stock llama.cpp from release',
    '[b11556](https://example.test) onward.',
  ].join('\n');
  const runtime = {
    ...llama,
    managed: { source: 'prism' },
    capabilities: {
      ...llama.capabilities,
      schema: {
        ...llama.capabilities?.schema,
        'spec-type': { choices: ['draft-mtp'] },
      },
    },
  };
  const options = {
    manifest: m,
    rows: buildGroupRows(m),
    card,
    runtimes: [llama, runtime],
    now: 100000,
    host: { ...host, gpus: [{ ...host.gpus[0], name: 'NVIDIA GPU' }] },
  };
  assert.deepEqual(chooseDownloadBundle(options)?.groups, [packs[1]]);
  const result = chooseDownloadBundle({ ...options, images: true });
  assert.deepEqual(result?.groups, [packs[1], images[1]]);
  assert.equal(result?.runtime.managed?.source, 'prism');
  assert.equal(
    chooseDownloadBundle({
      ...options,
      runtimes: [
        {
          ...llama,
          capabilities: { ...llama.capabilities, version: 'b11000' },
        },
      ],
    }),
    undefined,
  );
  assert.equal(
    chooseDownloadBundle({
      ...options,
      images: true,
      host: { ...options.host, disk_free_gib: 3.4 },
    }),
    undefined,
  );
});
const w2 = 'variant-a/model-Q4_K_M-00002-of-00002.gguf';
const proj = 'variant-a/mmproj-Q8_0.gguf';
const other = 'variant-b/mmproj-Q8_0.gguf';
const head = 'variant-a/mtp-model-Q4_K_M.gguf';
const card = `For image input, \`${w1}\` requires the projector \`${proj}\`.\nThe drafting head \`${head}\` is optional.`;
const dep = (name: string, kind: string, weights: string[]) => ({
  name,
  kind,
  size: gib,
  matched_weights: weights,
  status: 'header-confirmed',
});
const multi = (props: Partial<ManifestFile> = {}, projectorSize = gib) =>
  manifest(
    [
      file(w1, gib, props),
      file(w2),
      file(proj, projectorSize),
      file(other),
      file(head),
    ],
    [
      group('gguf-shards', [w1, w2], 'gguf_split'),
      group(proj, [proj], 'companion'),
      group(other, [other], 'companion'),
      group(head, [head], 'companion'),
    ],
    [
      dep(proj, 'projector', [w1, w2]),
      dep(other, 'projector', ['variant-b/model.gguf']),
      dep(head, 'draft-head', [w1, w2]),
    ],
  );

test('includes every GGUF shard and the exact required associated projector, not optional or other-variant companions', () => {
  const m = multi();
  const result = suggest(m, card)!;
  assert.deepEqual(result.groups, ['gguf-shards', proj]);
  assert.deepEqual(summaryFor(m, result.groups), {
    count: 3,
    toDownload: 3,
    size: 3 * gib,
    retryFiles: [],
    allDownloaded: false,
  });
  assert.match(result.includes[0].quote!, /requires the projector/);
  assert.match(
    result.excludes.find((x) => x.row.id === head)!.reason,
    /optional/,
  );
  assert.match(
    result.excludes.find((x) => x.row.id === other)!.reason,
    /different weights/,
  );
});

test('aliases preserve exact path selection while registered files are skipped', () => {
  const m = multi({ available_locally: true });
  const result = suggest(m, card)!;
  assert.deepEqual(result.groups, ['gguf-shards', proj]);
  assert.equal(summaryFor(m, result.groups).toDownload, 3);
  const registered = multi({ status: 'downloaded' });
  assert.deepEqual(summaryFor(registered, result.groups), {
    count: 3,
    toDownload: 2,
    size: 2 * gib,
    retryFiles: [],
    allDownloaded: false,
  });
  assert.equal(
    suggest(
      { ...m, files: m.files.map((f) => ({ ...f, available_locally: true })) },
      card,
    ),
    undefined,
  );
});

test('LFM-style publisher-matched media projector is recommended but not auto-picked without a pinned requirement', () => {
  const m = multi();
  m.dependencies![0].suggested = true;
  const result = suggest(
    m,
    'The vision encoder uses the mmproj files in this repository unchanged.',
  )!;
  assert.deepEqual(result.groups, ['gguf-shards']);
  assert.equal(
    result.excludes.find((x) => x.row.id === proj)?.recommended,
    true,
  );
  assert.equal(
    result.excludes.find((x) => x.row.id === other)?.recommended,
    false,
  );
});

test('duplicate basenames, fenced examples, and foreign names cannot auto-pick a companion', () => {
  for (const text of [
    'This model requires projector `mmproj-Q8_0.gguf`.',
    '```bash\nThis model requires projector `variant-a/mmproj-Q8_0.gguf`.\n```',
    'This model requires projector `variant-b/mmproj-Q8_0.gguf`.',
  ]) {
    const found = suggest(multi(), text);
    assert.ok(!found || found.groups.length === 1);
  }
});
test('required companions must be present, supported by engine, and within combined RAM/GPU/disk budgets', () => {
  const version = {
    ...llama,
    capabilities: { ...llama.capabilities, schema: {} },
  };
  assert.equal(suggest(multi(), card, [version]), undefined);
  assert.equal(suggest(multi({}, 9 * gib), card), undefined);
  assert.equal(
    suggest(multi(), card, [llama], { ...host, disk_free_gib: 2 }),
    undefined,
  );
  assert.equal(
    suggest(multi(), card.replace(proj, 'mmproj-missing.gguf')),
    undefined,
  );
  const incorrect = multi();
  incorrect.dependencies![0].matched_weights = ['other.gguf'];
  assert.equal(suggest(incorrect, card), undefined);
});

test('built-in MTP from header or scoped card is kept without a detached head', () => {
  const required = `The MTP target \`${w1}\` requires draft head \`${head}\`.`;
  const withHead = suggest(multi(), required)!;
  assert.ok(withHead.groups.includes(head));
  const integrated = suggest(multi({ mtp: 'built-in' }), required)!;
  assert.equal(integrated.integratedMtp, true);
  assert.deepEqual(integrated.groups, ['gguf-shards']);
  const explicit = suggest(
    multi(),
    required + '\n\nMTP is built into every quant.',
  )!;
  assert.deepEqual(explicit.groups, ['gguf-shards']);
});

test('only complete conventional SafeTensors snapshot groups with a compatible installed engine are selected', () => {
  const single = ['model.safetensors', 'config.json', 'tokenizer.json'];
  const sharded = [
    'model-00001-of-00002.safetensors',
    'model-00002-of-00002.safetensors',
    'model.safetensors.index.json',
    'config.json',
    'tokenizer.json',
    'preprocessor_config.json',
  ];
  for (const names of [single, sharded]) {
    const groupId = 'bundle-Model snapshot';
    const m = manifest(
      names.map((name) => file(name)),
      [group(groupId, names, 'safetensors')],
    );
    assert.deepEqual(suggest(m, '', [vllm])?.groups, [groupId]);
    assert.equal(summaryFor(m, [groupId]).count, names.length);
    assert.equal(suggest(m), undefined);
    assert.equal(
      suggest({ ...m, groups: [group(names[0], [names[0]])] }, '', [vllm]),
      undefined,
    );
    assert.equal(
      suggest(
        { ...m, groups: [group(groupId, names, 'safetensors', false)] },
        '',
        [vllm],
      ),
      undefined,
    );
  }
});

test('Prism-only packs require installed Prism and stock Bonsai alternatives honor explicit minimum build', () => {
  const prismOnly = 'bonsai-PQ2_0.gguf';
  const stock = 'bonsai-Q2_0.gguf';
  const m = manifest(
    [file(prismOnly, 2 * gib), file(stock, gib)],
    [group(prismOnly, [prismOnly]), group(stock, [stock])],
  );
  const doc =
    '`Q2_0` runs on stock llama.cpp from release [b11556](https://example.test).';
  assert.deepEqual(suggest(m, doc)?.groups, [stock]);
  assert.equal(
    suggest(m, doc, [
      { ...llama, capabilities: { ...llama.capabilities, version: 'b11000' } },
    ]),
    undefined,
  );
  assert.deepEqual(
    suggest(m, doc, [{ ...llama, managed: { source: 'prism' } }])?.groups,
    [prismOnly],
  );
  assert.equal(suggest(m, doc, []), undefined);
});

test('DFlash artifacts are never proposed as primary weights and ties prefer a lower unambiguous group', () => {
  const names = [
    'MTP/dflash-Model-Q8_0.gguf',
    'model-BF16.gguf',
    'model-F16.gguf',
    'model-Q8_0.gguf',
  ];
  const m = manifest(
    names.map((name, i) => file(name, i === 3 ? gib : 2 * gib)),
    names.map((name) => group(name, [name])),
  );
  assert.equal(buildGroupRows(m)[0].type, 'Draft model');
  const picked = suggest(
    m,
    '<li>MTP (optional) is built into every quant for faster inference.</li>',
  );
  assert.deepEqual(picked?.groups, ['model-Q8_0.gguf']);
  assert.equal(picked?.integratedMtp, true);
});

test('optional projector precision claims are suggestions only and still need engine and budget fit', () => {
  const qq = 'model-Q2_0.gguf';
  const mm = 'model-mmproj-Q8_0.gguf';
  const doc =
    '| Vision tower | mmproj (Q8_0) | optional — multimodal input only |';
  const m = manifest(
    [file(qq), file(mm, gib, { role: 'projector' })],
    [group(qq, [qq]), group(mm, [mm], 'companion')],
    [dep(mm, 'projector', [qq])],
  );
  assert.deepEqual(suggest(m, doc)?.groups, [qq]);
  assert.equal(suggest(m, doc)?.excludes[0].recommended, true);
  assert.equal(
    suggest(m, doc, [llama], { ...host, disk_free_gib: 1.5 })?.excludes[0]
      .recommended,
    false,
  );
});
