import { summaryFor, type GroupRow } from './repository-model.ts';
import type { SetupHint } from './setup-suggestions';
import type {
  HostSettings,
  HostSnapshot,
  RepositoryManifest,
  Runtime,
} from './types';
import { variantBudget } from './variant-fit.ts';

type Dependency = NonNullable<RepositoryManifest['dependencies']>[number];
type Options = {
  manifest: RepositoryManifest;
  rows: readonly GroupRow[];
  runtimes: readonly Runtime[];
  host?: HostSnapshot;
  settings?: Partial<HostSettings>;
  card?: string | null;
  quant?: SetupHint;
  packings?: readonly { device: string; hint: SetupHint }[];
  images?: boolean;
  now?: number;
};
type Extra = {
  row: GroupRow;
  quote?: string;
  reason: string;
  recommended?: boolean;
};
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0;
const aux = (row: GroupRow) =>
  row.type === 'Projector candidate' || row.type === 'Drafting head candidate';

function cardLines(card?: string | null) {
  const text = (card ?? '')
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '')
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
    .replace(/<img\b[^>]*>/gi, '');
  let fence = '';
  const out: string[] = [];
  let previous = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (new RegExp(`^${fence[0]}{${fence.length},}\\s*$`).test(line))
        fence = '';
      previous = '';
    } else {
      const marker = line.match(/^(`{3,}|~{3,})/);
      if (marker) fence = marker[1];
      if (marker || !line || line.length > 420) {
        if (!marker && line.length > 420 && line.length <= 4096)
          out.push(
            ...line
              .split(/(?<=[.!?])\s+/)
              .filter((sentence) => sentence.length <= 420),
          );
        previous = '';
        continue;
      }
      out.push(line);
      if (
        previous &&
        previous.length + line.length < 420 &&
        !/[.!?]$/.test(previous) &&
        !/^[-*#|><]/.test(previous) &&
        !/^[-*#|><]/.test(line)
      )
        out.push(previous + '\n' + line);
      previous = line;
    }
  }
  return out;
}

const escapeRE = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function namesIn(
  line: string,
  names: readonly string[],
  basenameCounts: ReadonlyMap<string, number>,
) {
  const mentions = (s: string) =>
    new RegExp(
      `(?:^|[^\\w.\\/-])${escapeRE(s)}(?=$|[^\\w./-]|\\.(?:\\s|$))`,
    ).test(line);
  return names.some((name) => {
    const base = name.split('/').at(-1) ?? name;
    return mentions(name) || (basenameCounts.get(base) === 1 && mentions(base));
  });
}
const quantFromFilename = (name: string) =>
  name
    .replace(/\.gguf$/i, '')
    .replace(/-\d{5}-of-\d{5}$/i, '')
    .replace(/[-_.]mtp$/i, '')
    .match(
      /(?:^|[/_.-])((?:PTQ1_0|PQ2_0|IQ\d+|Q\d+)(?:_[A-Z0-9]+){0,3}|BF16|F16|F32)$/i,
    )?.[1];
const quantIn = (text: string, quant: string) =>
  new RegExp(`(?:^|[^A-Z0-9_])${escapeRE(quant)}(?=$|[^A-Z0-9_])`, 'i').test(
    text,
  );
const requires =
  /\b(?:requires?|required|must (?:use|include|download|load|supply)|needs?|mandatory)\b/i;
const optional =
  /\b(?:optional|not (?:needed|required|necessary)|isn't required|only if|only when|if you|may (?:use|add)|for (?:faster|speed|speculative acceleration)|example)\b/i;
const negative =
  /\b(?:cannot|not supported|unsupported|do not|don't|avoid|instead|only if)\b/i;
const media =
  /\b(?:projector|mmproj|multimodal|vision|images?|audio|speech|video)\b/i;
const draft = /\b(?:draft|mtp|speculative)\b/i;
const engineNames =
  /\b(?:prism(?:\s*ml)?|llama\.cpp|vllm|sglang|transformers|mlx|ollama)\b/i;
const specialQuants = ['PTQ1_0', 'PQ2_0'];
export const needsPrism = (name: string) =>
  specialQuants.some((q) => quantIn(name, q));
const restrictedFormats =
  /(?:^|[\W_])(?:NVFP4|MXFP4(?:_MOE)?|GPTQ|AWQ)(?=$|[\W_])/i;

function backendRequirement(
  weight: GroupRow,
  lines: readonly string[],
  bases: ReadonlyMap<string, number>,
) {
  const filenames = weight.files.map(({ name }) => name);
  const marks = [
    ...specialQuants.filter((q) => filenames.some((n) => quantIn(n, q))),
    ...filenames.flatMap((name) => quantFromFilename(name) ?? []),
    ...(weight.quantization !== 'Unknown' ? [weight.quantization] : []),
  ];
  const named = lines
    .flatMap((line) => line.split(/;\s+|\.\s+(?=[A-Z])/))
    .filter(
      (line) =>
        /`|\.gguf\b|\.safetensors\b|\b(?:requires?|runs on|needs?)\b/i.test(
          line,
        ) &&
        (namesIn(line, filenames, bases) ||
          marks.some((q) => quantIn(line, q))),
    );
  const positiveClaims = named.filter(
    (line) =>
      (requires.test(line) ||
        /\b(?:works with|runs on|runs with|compatible with|from build)\b/i.test(
          line,
        )) &&
      engineNames.test(line) &&
      !negative.test(line) &&
      !/\b(?:rejects?|incompatible|does not)\b/i.test(line),
  );
  const unknown = positiveClaims.some(
    (line) =>
      /\b(?:requires?|must use|only)\b/i.test(line) &&
      /\b(?:sglang|transformers|mlx|ollama)\b/i.test(line) &&
      !/\b(?:prism|llama\.cpp|vllm)\b/i.test(line),
  );
  const build = positiveClaims.flatMap((line) => {
    const hit = line.match(/\b(?:build\s+)?b(\d{3,})\b/i);
    return hit ? [Number(hit[1])] : [];
  });
  return {
    prism:
      filenames.some(needsPrism) ||
      positiveClaims.some((line) => /\bprism(?:ml)?\b/i.test(line)),
    stock: positiveClaims.some((line) => /\bstock llama\.cpp\b/i.test(line)),
    vllm: positiveClaims.some(
      (line) => /\bvllm\b/i.test(line) && requires.test(line),
    ),
    unknown,
    minBuild: build.length ? Math.max(...build) : undefined,
    named,
  };
}

function runtimeFits(
  runtime: Runtime,
  format: 'gguf' | 'safetensors',
  requirement: ReturnType<typeof backendRequirement>,
) {
  const formats = runtime.capabilities?.formats ?? runtime.formats;
  const prism = runtime.managed?.source === 'prism';
  const build = (runtime.capabilities?.version || runtime.version)?.match(
    /(?:\bb|\b(?:build|version)[: ]+\s*|^)(\d{3,})\b/i,
  )?.[1];
  return (
    runtime.trust !== false &&
    !!formats?.some((f) => f.toLowerCase() === format) &&
    !requirement.unknown &&
    !(requirement.prism && (requirement.stock || requirement.vllm)) &&
    (!requirement.prism || prism) &&
    (!requirement.stock || (!prism && runtime.engine === 'llama.cpp')) &&
    (!requirement.vllm || runtime.engine === 'vllm') &&
    (!requirement.minBuild ||
      (!!build && Number(build) >= requirement.minBuild)) &&
    (format === 'gguf'
      ? runtime.engine === 'llama.cpp'
      : runtime.engine === 'vllm')
  );
}

function fit(
  weight: GroupRow,
  companions: readonly GroupRow[],
  runtime: Runtime,
  options: Options,
) {
  const { host, settings, now = Date.now() } = options;
  if (
    !host ||
    host.pressure ||
    host.stale ||
    !positive(host.ts) ||
    now / 1000 - host.ts > Math.max(10, 2 * (settings?.sample_seconds ?? 2))
  )
    return;
  const bytes = weight.size! + companions.reduce((n, row) => n + row.size!, 0);
  const gpu = variantBudget(
    host,
    settings?.gpu_headroom_mib,
    settings?.sample_seconds,
    now,
  );
  const gpuLayers = runtime.capabilities?.schema?.['gpu-layers'];
  const cpu = runtime.managed?.backend === 'cpu' || gpuLayers?.cpu_only;
  const ram = host.ram_available_mib;
  const enoughRam =
    positive(ram) && positive(host.ram_total_mib) && ram <= host.ram_total_mib;
  const usableRam = enoughRam
    ? Math.max(
        0,
        ram - (settings?.ram_headroom_mib ?? 4096) - Math.max(1024, 0.15 * ram),
      ) * MiB
    : 0;
  if (!cpu && gpu && bytes <= gpu.bytes)
    return {
      rank: 0,
      reason: `The complete bundle is within the current ${gpu.gpu} memory budget for ${runtime.name}. Context and runtime allocations still need checking.`,
    };
  if (runtime.engine !== 'llama.cpp') return;
  if ((cpu || host.gpus?.length === 0) && bytes <= usableRam)
    return {
      rank: 1,
      reason: `The complete bundle is within the current RAM budget for ${runtime.name}. CPU performance and context size are not measured.`,
    };
  if (
    !cpu &&
    gpu &&
    gpuLayers &&
    bytes - weight.size! <= gpu.bytes &&
    bytes - gpu.bytes <= usableRam
  )
    return {
      rank: 2,
      reason: `The complete bundle may fit with partial CPU offload in ${runtime.name}; it does not fit entirely on the GPU.`,
    };
}

// A device-specific preference only applies to the named packing, not every
// quant mentioned later in the same paragraph (often benchmark comparisons).
function devicePreference(lines: string[], options: Options) {
  const gpu =
    options.host &&
    variantBudget(
      options.host,
      options.settings?.gpu_headroom_mib,
      options.settings?.sample_seconds,
      options.now,
    );
  const vendor = gpu?.gpu?.match(/\b(NVIDIA|AMD|Intel|Apple)\b/i)?.[1];
  if (!vendor) return;
  const preferences = new Map<string, string>();
  for (const line of lines) {
    const hit = line
      .replace(/[*`]/g, '')
      .match(
        /^(?:[-#> ]+)?([A-Z]+\d+(?:_[A-Z0-9]+){1,4})\s+(?:is\s+)?(?:the pick|recommended|preferred|best)\s+(?:on|for)\s+(NVIDIA|AMD|Intel|Apple)\b/i,
      );
    if (hit && hit[2].toLowerCase() === vendor.toLowerCase())
      preferences.set(hit[1].toUpperCase(), line);
  }
  const assisted = options.packings?.find(
    (item) => item.device === vendor.toUpperCase(),
  )?.hint;
  const verified =
    assisted?.key === 'quant' &&
    typeof assisted.value === 'string' &&
    /^[A-Z0-9_]+$/.test(assisted.value) &&
    quantIn(assisted.quote, assisted.value) &&
    options.card?.includes(assisted.quote) &&
    new RegExp(`\\b${vendor}\\b`, 'i').test(assisted.quote)
      ? assisted
      : undefined;
  if (preferences.size !== 1 && !verified) return;
  if (preferences.size !== 1 && verified)
    return {
      value: String(verified.value),
      quote: verified.quote,
      vendor,
      assisted: verified,
    };
  const [value, quote] = [...preferences][0];
  const mtp = lines.find(
    (line) =>
      /\bMTP variants? include\b.*\bdraft head\b/i.test(line) &&
      /\b(?:speeds? up|faster|accelerates?)\b/i.test(line) &&
      new RegExp(`\\b${vendor}\\b`, 'i').test(line) &&
      !negative.test(line),
  );
  return { value, quote, mtp, vendor, assisted: undefined };
}

/** The snapshot may be complete as a download but unusable on its own. */
export function companionRepository(manifest: RepositoryManifest) {
  const tags = new Set(manifest.tags?.map((tag) => tag.toLowerCase()));
  const names = new Set(manifest.files.map((file) => file.name));
  if (tags.has('draft-model') || tags.has('speculative-decoding-draft'))
    return 'The publisher identifies this as a speculative draft model. Choose the target model first and check that the engine supports this draft format.';
  if (
    tags.has('peft') &&
    (tags.has('lora') || tags.has('qlora')) &&
    names.has('adapter_config.json') &&
    !names.has('model.safetensors') &&
    !names.has('model.safetensors.index.json') &&
    !manifest.files.some((file) => /\.gguf$/i.test(file.name))
  )
    return 'This repository contains a LoRA adapter. Download its compatible base model first; the adapter cannot run by itself.';
}

export function chooseDownloadBundle(options: Options) {
  const { manifest, rows, runtimes, card, quant } = options;
  if (manifest.gated || companionRepository(manifest)) return;
  const prose = cardLines(card);
  const preference = devicePreference(prose, options);
  const lines = prose.filter(
    (line) =>
      requires.test(line) ||
      optional.test(line) ||
      engineNames.test(line) ||
      /\b(?:mtp|mmproj)\b|\.(?:gguf|safetensors)\b|^\[b\d+\]/i.test(line),
  );
  if (lines.length > 1024) return;
  const bases = new Map<string, number>();
  const fileMeta = new Map(manifest.files.map((f) => [f.name, f]));
  for (const f of manifest.files) {
    const base = f.name.split('/').at(-1)!;
    bases.set(base, (bases.get(base) ?? 0) + 1);
  }
  const ready = (row: GroupRow) =>
    row.complete &&
    row.count > 0 &&
    row.downloading_count === 0 &&
    positive(row.size) &&
    row.files.every((f) => positive(f.size));
  const weightRows = rows.filter((r) => r.type === 'Model weights');
  if (weightRows.length > 192) return;
  const weights = weightRows.filter(
    (row) =>
      ready(row) &&
      (row.kind === 'safetensors' ||
        (row.files.every((f) => /\.gguf$/i.test(f.name)) &&
          !row.files.some((f) =>
            /(?:^|\/)imatrix(?:[._-]|$)/i.test(f.name),
          ))) &&
      !restrictedFormats.test(row.name),
  );
  const candidateExtras = rows.filter(aux);
  if (candidateExtras.length > 128) return;
  const extraMentions = new Map(
    candidateExtras.map((extra) => [
      extra.id,
      lines.filter((line) =>
        namesIn(
          line,
          extra.files.map(({ name }) => name),
          bases,
        ),
      ),
    ]),
  );
  const extraFileNames = new Set(
    candidateExtras.flatMap((extra) =>
      extra.files.flatMap(({ name }) => {
        const base = name.split('/').at(-1)!;
        return bases.get(base) === 1 ? [name, base] : [name];
      }),
    ),
  );
  const scopedRows = new Map<string, GroupRow[]>();
  const matchingWeights = (line: string) => {
    let found = scopedRows.get(line);
    if (!found) {
      found = weightRows.filter((r) =>
        namesIn(
          line,
          r.files.map(({ name }) => name),
          bases,
        ),
      );
      scopedRows.set(line, found);
    }
    return found;
  };
  const dependencies = manifest.dependencies ?? [];
  const wanted =
    typeof quant?.value === 'string' && /^[A-Z0-9_]+$/i.test(quant.value)
      ? quant.value
      : undefined;
  const named = wanted
    ? weights.filter((row) => row.files.some((f) => quantIn(f.name, wanted)))
    : [];
  const candidates = weights
    .flatMap((row) => {
      const format = row.kind === 'safetensors' ? 'safetensors' : 'gguf';
      const requirement = backendRequirement(row, lines, bases);
      const selectedNames = new Set(row.files.map((f) => f.name));
      const integratedMtp =
        row.files.some(
          (f) =>
            fileMeta.get(f.name)?.mtp === 'built-in' ||
            (/(?:^|[_.-])MTP(?:[_.-]|$)/i.test(f.name.split('/').at(-1)!) &&
              lines.some((line) =>
                /\bMTP variants? include\b.*\bdraft head\b/i.test(line),
              )),
        ) ||
        lines.some(
          (line) =>
            /\bmtp\b/i.test(line) &&
            /\b(?:built[- ]in(?:to)?|embedded|integrated|included)\b/i.test(
              line,
            ) &&
            (/\b(?:every|all)\s+(?:quant\w*|gguf\w*|variant\w*)/i.test(line) ||
              requirement.named.includes(line)) &&
            !negative.test(line),
        );
      const matched = (dep: Dependency) =>
        !!dep.matched_weights?.length &&
        [...selectedNames].every((name) => dep.matched_weights!.includes(name));
      const belongsToOtherWeights = (extra: GroupRow) =>
        extra.files.some(({ name }) =>
          dependencies.some(
            (dep) =>
              dep.name === name &&
              !!dep.matched_weights?.length &&
              !matched(dep),
          ),
        );
      const associated = (extra: GroupRow, kind: 'projector' | 'draft-head') =>
        extra.files.every(({ name }) =>
          dependencies.some(
            (dep) =>
              dep.name === name &&
              dep.kind === kind &&
              matched(dep) &&
              (kind === 'projector' || dep.status === 'header-confirmed'),
          ),
        );
      const includes: Extra[] = [];
      const excludes: Extra[] = [];
      const applies = (line: string) => {
        const contextWeights = matchingWeights(line);
        return (
          !contextWeights.length ||
          (contextWeights.length === 1 && contextWeights[0].id === row.id)
        );
      };
      let missingRequired =
        format === 'gguf' &&
        lines.some(
          (line) =>
            requires.test(line) &&
            applies(line) &&
            !negative.test(line) &&
            !optional.test(line) &&
            !(integratedMtp && draft.test(line) && !media.test(line)) &&
            [...line.matchAll(/(?:^|[^\w./-])([\w./-]+\.gguf)\b/gi)].some(
              ([, file]) =>
                /(?:^|[/_.-])(?:mmproj|[a-z]*projector|draft|mtp)(?:[_.-]|$)/i.test(
                  file,
                ) && !extraFileNames.has(file.replace(/^\.\//, '')),
            ),
        );
      for (const role of [
        'Projector candidate',
        'Drafting head candidate',
      ] as const) {
        const isDraft = role === 'Drafting head candidate';
        const required: Extra[] = [];
        for (const extra of candidateExtras.filter(
          (item) => item.type === role,
        )) {
          const mentions = extraMentions.get(extra.id) ?? [];
          const scoped = mentions.filter(
            (line) =>
              applies(line) &&
              (!belongsToOtherWeights(extra) ||
                matchingWeights(line).length > 0),
          );
          const quote = scoped.find(
            (line) =>
              requires.test(line) &&
              (isDraft ? draft : media).test(line) &&
              !negative.test(line) &&
              !optional.test(line),
          );
          if (isDraft && integratedMtp) {
            excludes.push({
              row: extra,
              reason:
                'The selected weights already include MTP; a separate head was not selected.',
            });
            continue;
          }
          if (!quote || scoped.some((line) => optional.test(line))) {
            const publishedProjector =
              !isDraft &&
              associated(extra, 'projector') &&
              extra.files.some(({ name }) =>
                dependencies.some(
                  (dep) => dep.name === name && matched(dep) && dep.suggested,
                ),
              );
            const referencePrecision =
              !isDraft && quantFromFilename(extra.files[0].name);
            const optionalConfirmedPrecision =
              referencePrecision &&
              associated(extra, 'projector') &&
              candidateExtras.filter(
                (c) =>
                  c.type === 'Projector candidate' &&
                  quantFromFilename(c.files[0].name) === referencePrecision &&
                  associated(c, 'projector'),
              ).length === 1 &&
              lines.some(
                (line) =>
                  /\b(?:mmproj|vision (?:tower|encoder))\b/i.test(line) &&
                  /\b(?:ships|pack|optional|recommended|used)\b/i.test(line) &&
                  !/\breference\b/i.test(line) &&
                  !negative.test(line) &&
                  quantIn(line, referencePrecision) &&
                  applies(line),
              );
            const recommended =
              ready(extra) &&
              (publishedProjector ||
                !!optionalConfirmedPrecision ||
                (associated(extra, isDraft ? 'draft-head' : 'projector') &&
                  scoped.some(
                    (line) =>
                      /\b(?:recommended?|preferred?|use)\b/i.test(line) &&
                      (isDraft ? draft : media).test(line) &&
                      !negative.test(line),
                  )));
            excludes.push({
              row: extra,
              recommended,
              reason: belongsToOtherWeights(extra)
                ? 'Published file association points to different weights.'
                : recommended
                  ? isDraft
                    ? 'Matching optional drafting head. Add it only if you want speculative decoding.'
                    : 'Matching optional projector. Add it for supported media input.'
                  : scoped.some((line) => optional.test(line))
                    ? 'The pinned card describes this file as optional.'
                    : 'The pinned card and manifest do not establish that these weights need this file.',
            });
            continue;
          }
          const exactWeightPair =
            !isDraft ||
            namesIn(
              quote,
              row.files.map(({ name }) => name),
              bases,
            ) ||
            extra.files.every(({ name }) =>
              dependencies.some(
                (dep) =>
                  dep.name === name &&
                  matched(dep) &&
                  dep.matched_weights!.length === selectedNames.size,
              ),
            );
          if (
            !exactWeightPair ||
            !associated(extra, isDraft ? 'draft-head' : 'projector') ||
            !ready(extra)
          ) {
            missingRequired = true;
            excludes.push({
              row: extra,
              reason:
                'The card names this file, but the matching complete companion could not be verified.',
            });
            continue;
          }
          required.push({
            row: extra,
            quote,
            reason: isDraft
              ? 'The pinned card requires this detached head and the manifest confirms the match.'
              : 'The pinned card requires this projector and the manifest confirms the match.',
          });
        }
        if (required.length > 1) missingRequired = true;
        else includes.push(...required);
      }
      if (missingRequired) return [];
      const vision = ({ row: extra }: Extra) =>
        extra.type === 'Projector candidate' &&
        ready(extra) &&
        associated(extra, 'projector') &&
        extra.files.every(({ name }) =>
          dependencies.some(
            (dep) =>
              dep.name === name &&
              matched(dep) &&
              dep.status === 'header-confirmed' &&
              dep.modalities?.some((m) => ['image', 'input_image'].includes(m)),
          ),
        );
      const imageOptions = excludes.filter(vision);
      const hasProjector = includes.some(
        (item) => item.row.type === 'Projector candidate',
      );
      if (!hasProjector && imageOptions.length) {
        const preferred = imageOptions.filter((item) => item.recommended);
        const compact = imageOptions.filter(
          (item) =>
            quantFromFilename(item.row.files[0].name)?.toUpperCase() === 'Q8_0',
        );
        const pick = preferred.length
          ? preferred
          : compact.length
            ? compact
            : imageOptions;
        if (pick.length === 1) {
          const extra = pick[0];
          extra.recommended = true;
          extra.reason = preferred.length
            ? extra.reason
            : 'Matched vision projector for image input.' +
              (compact.length &&
              imageOptions.some((item) => item.row.size! > extra.row.size!)
                ? ' Q8 is a space-saving alternative to higher precision.'
                : '');
          if (options.images) {
            includes.push(extra);
            excludes.splice(excludes.indexOf(extra), 1);
          }
        }
      }
      if (options.images && !includes.some(vision)) return [];
      const groups = [row.id, ...includes.map(({ row }) => row.id)];
      const summary = summaryFor(manifest, groups);
      if (
        summary.allDownloaded ||
        (row.available_locally &&
          includes.every((extra) => extra.row.available_locally)) ||
        (options.host?.disk_free_gib != null &&
          summary.size! > options.host.disk_free_gib * GiB)
      )
        return [];
      return runtimes
        .flatMap((runtime) => {
          if (!runtimeFits(runtime, format, requirement)) return [];
          const schema = runtime.capabilities?.schema;
          if (
            includes.some(({ row }) =>
              row.type === 'Projector candidate'
                ? !schema?.mmproj
                : !(schema?.['spec-draft-model'] || schema?.['model-draft']),
            )
          )
            return [];
          const placement = fit(
            row,
            includes.map(({ row }) => row),
            runtime,
            options,
          );
          if (!placement) return [];
          const preferred =
            preference &&
            placement.rank !== 1 &&
            row.files.some((f) => quantIn(f.name, preference.value))
              ? preference
              : undefined;
          const accelerate = !!(
            preferred?.mtp &&
            integratedMtp &&
            schema?.['spec-type']?.choices?.includes('draft-mtp')
          );
          const evidence: SetupHint | undefined =
            preferred?.assisted ??
            (preferred
              ? {
                  key: 'quant',
                  value: preferred.value,
                  quote: preferred.quote,
                  source_url: `https://huggingface.co/${manifest.repo}/blob/${manifest.revision}/README.md`,
                }
              : named.length === 1 && named[0].id === row.id
                ? quant
                : undefined);
          return [
            {
              row,
              groups,
              includes,
              excludes: excludes.map((extra) => {
                const flag =
                  extra.row.type === 'Projector candidate'
                    ? schema?.mmproj
                    : schema?.['spec-draft-model'] || schema?.['model-draft'];
                if (!extra.recommended) return extra;
                if (!flag)
                  return {
                    ...extra,
                    recommended: false,
                    reason:
                      'The selected engine does not advertise support for this companion.',
                  };
                const withExtra = summaryFor(manifest, [
                  ...groups,
                  extra.row.id,
                ]);
                if (
                  !fit(
                    row,
                    [...includes.map((included) => included.row), extra.row],
                    runtime,
                    options,
                  ) ||
                  (options.host?.disk_free_gib != null &&
                    withExtra.size! > options.host.disk_free_gib * GiB)
                )
                  return {
                    ...extra,
                    recommended: false,
                    reason:
                      'The matching companion may exceed the current memory or disk budget.',
                  };
                return extra;
              }),
              integratedMtp,
              accelerate,
              devicePreferred: !!preferred,
              runtime,
              placement,
              evidence,
              reason: [
                preferred &&
                  (preferred.assisted
                    ? `The local helper identified ${preferred.value} for ${preferred.vendor} in the publisher’s card.`
                    : `The publisher prefers ${preferred.value} on ${preferred.vendor}.`),
                accelerate &&
                  'The publisher reports faster decoding with the included draft head. This engine offers draft-mtp.',
                requirement.minBuild &&
                  `Requires build b${requirement.minBuild} or later.`,
                placement.reason,
              ]
                .filter(Boolean)
                .join(' '),
              label: evidence
                ? String(evidence.value)
                : (quantFromFilename(row.files[0].name) ??
                  (row.quantization !== 'Unknown'
                    ? row.quantization
                    : row.name)),
            },
          ];
        })
        .sort((a, b) => a.placement.rank - b.placement.rank)
        .slice(0, 1);
    })
    .sort(
      (a, b) =>
        Number(b.devicePreferred) - Number(a.devicePreferred) ||
        Number(!a.evidence) - Number(!b.evidence) ||
        a.placement.rank - b.placement.rank ||
        Number(b.accelerate) - Number(a.accelerate) ||
        b.row.size! - a.row.size!,
    );
  // Two equally plausible builds without a publisher preference are not a
  // safe tie to break by filename. Try the next independently rankable group.
  return candidates.find(
    (candidate) =>
      candidate.evidence ||
      candidates.filter(
        (other) =>
          !other.evidence &&
          other.placement.rank === candidate.placement.rank &&
          other.row.size === candidate.row.size,
      ).length === 1,
  );
}
