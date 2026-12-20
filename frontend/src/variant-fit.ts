import type { Artifact, CatalogFiles, HostSnapshot } from './types/index';
import type { Variant } from './variants';
import type { GroupRow } from './repository-model';

type Dependency = NonNullable<
  CatalogFiles['capabilities']
>['dependencies'][number];
const mib = 1024 ** 2;
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0;

export function projectorForBuild(projectors: Dependency[], id?: string) {
  const matches = (item: Dependency) =>
    !!id && item.matched_weights?.includes(id);
  const associated = projectors.filter(matches);
  const preferred = projectors.filter(
    (item) =>
      item.suggested && (matches(item) || !item.matched_weights?.length),
  );
  const options = [...new Set([...associated, ...preferred])];
  const best =
    preferred.length === 1
      ? preferred[0]
      : associated.length === 1 && options.length === 1
        ? associated[0]
        : undefined;
  return {
    associated,
    options,
    recommended: positive(best?.size) ? best : undefined,
  };
}

export function variantBudget(
  host: HostSnapshot,
  headroomMiB?: number,
  sampleSeconds = 2,
  now = Date.now(),
) {
  // Even a formerly fresh cached sample can age out while the tab is asleep.
  if (
    host.stale ||
    host.gpu_stale ||
    !positive(host.ts) ||
    now / 1000 - host.ts > Math.max(10, 2 * sampleSeconds) ||
    host.pressure
  )
    return null;
  const gpu = [...(host.gpus ?? [])]
    .filter(
      (g) =>
        positive(g.total_mib) &&
        positive(g.free_mib) &&
        g.free_mib <= g.total_mib,
    )
    .sort((a, b) => b.free_mib! - a.free_mib! || a.index - b.index)[0];
  if (!gpu) return null;
  const free = gpu.free_mib!;
  // Weight sizes alone do not predict KV/cache or prompt-dependent media
  // buffers. Reserve a cushion in addition to the configured safety margin.
  const reserved = Math.ceil(
    (headroomMiB != null && Number.isFinite(headroomMiB)
      ? Math.max(0, headroomMiB)
      : 1024) + Math.max(1024, free * 0.15),
  );
  return {
    gpu: gpu.name,
    free,
    reserved,
    bytes: Math.max(0, free - reserved) * mib,
  };
}

/** Reserve the most plausible projector, or the largest one if ambiguous. */
function projectorBudget(dependencies: readonly Dependency[], id: string) {
  const projectors = dependencies.filter(
    (item) => !item.kind || item.kind === 'projector',
  );
  const { options, recommended } = projectorForBuild(projectors, id);
  // An ambiguous projector remains a manual choice. Count one file at most.
  const companions = recommended
    ? [recommended]
    : options.length
      ? options
      : projectors.filter((item) => !item.matched_weights?.length);
  if (
    companions.some((item) => !positive(item.size)) ||
    dependencies.some(
      (item) =>
        item.kind === 'projector-candidate' &&
        (!item.matched_weights?.length || item.matched_weights.includes(id)),
    )
  )
    return null;
  return Math.max(0, ...companions.map((item) => item.size!));
}

export function recommendVariant(
  variants: Variant[],
  dependencies: Dependency[],
  budgetBytes: number,
) {
  const possible = variants.flatMap((v) => {
    if (v.format !== 'GGUF' || !v.complete || !positive(v.bytes)) return [];
    const companionBytes = projectorBudget(dependencies, v.id);
    return companionBytes === null
      ? []
      : [{ id: v.id, bytes: v.bytes, companionBytes }];
  });
  const candidate = possible
    .filter((v) => v.bytes + v.companionBytes <= budgetBytes)
    .sort(
      (a, b) =>
        b.bytes - a.bytes ||
        a.companionBytes - b.companionBytes ||
        a.id.localeCompare(b.id),
    )[0];
  return { candidate, evaluated: possible.length };
}

export type RepositoryWeightFit = {
  kind: 'fits' | 'offload' | 'exceeds' | 'unknown' | 'not-applicable';
  reason: string;
  /** Weight size plus one conservative projector allowance, if present. */
  bytes?: number;
  companionBytes?: number;
  vramBudgetBytes?: number;
  ramBudgetBytes?: number;
};

export function hasFileFitBadge(
  kind?: RepositoryWeightFit['kind'],
): kind is 'fits' | 'offload' | 'exceeds' {
  return kind === 'fits' || kind === 'offload' || kind === 'exceeds';
}

export type RepositoryWeightFitOptions = {
  gpuHeadroomMiB?: number;
  ramHeadroomMiB?: number;
  sampleSeconds?: number;
  /** True only when the relevant runtime is known to support GGUF offload. */
  partialOffloadSupported?: boolean;
  now?: number;
};

type WeightRow = Pick<GroupRow, 'id' | 'type' | 'complete' | 'size'> & {
  files: ReadonlyArray<Pick<GroupRow['files'][number], 'name' | 'size'>>;
};

/** The repository list supplies names and sizes, not the picker's associations. */
export function repositoryProjectorDependencies(
  rows: readonly WeightRow[],
): Dependency[] {
  return rows.flatMap((row) =>
    row.type === 'Projector candidate'
      ? row.files.map((file) => ({
          name: file.name,
          size: file.size,
          kind: 'projector',
        }))
      : [],
  );
}

/** Advisory placement only. It never approves, rejects, or modifies a download. */
export function repositoryWeightFit(
  row: WeightRow,
  dependencies: readonly Dependency[],
  host?: HostSnapshot | null,
  options: RepositoryWeightFitOptions = {},
): RepositoryWeightFit {
  if (
    row.type !== 'Model weights' ||
    row.files.length === 0 ||
    !row.files.every((file) => /\.gguf$/i.test(file.name))
  )
    return {
      kind: 'not-applicable',
      reason: 'No GGUF weight estimate for this row.',
    };
  if (
    !row.complete ||
    !positive(row.size) ||
    row.files.some((file) => !positive(file.size))
  )
    return {
      kind: 'unknown',
      reason: 'The complete weight size is not known.',
    };

  return ggufWeightFit(row.id, row.size, dependencies, host, options);
}

/** An installed copy does not imply it fits the current hardware budget. */
export function installedWeightFit(
  artifact: Artifact,
  host?: HostSnapshot | null,
  options: RepositoryWeightFitOptions = {},
): RepositoryWeightFit {
  if (artifact.format.toLowerCase() !== 'gguf') {
    return {
      kind: 'not-applicable',
      reason: 'No GGUF weight estimate for this row.',
    };
  }
  if (artifact.storage_missing?.length || !positive(artifact.size_bytes)) {
    return {
      kind: 'unknown',
      reason: 'The complete weight size is not known.',
    };
  }
  const projectors: Dependency[] = (artifact.companion_files ?? [])
    .filter((file) => file.role === 'projector')
    .map((file) => ({
      name: file.name,
      size: file.size_bytes ?? null,
      kind: 'projector',
    }));
  return ggufWeightFit(
    artifact.id,
    artifact.size_bytes,
    projectors,
    host,
    options,
  );
}

function ggufWeightFit(
  id: string,
  weightBytes: number,
  dependencies: readonly Dependency[],
  host: HostSnapshot | null | undefined,
  {
    gpuHeadroomMiB,
    ramHeadroomMiB,
    sampleSeconds,
    partialOffloadSupported,
    now,
  }: RepositoryWeightFitOptions,
): RepositoryWeightFit {
  const gpu = host && variantBudget(host, gpuHeadroomMiB, sampleSeconds, now);
  if (!gpu)
    return {
      kind: 'unknown',
      reason: 'A fresh GPU memory budget is unavailable.',
    };

  const companionBytes = projectorBudget(dependencies, id);
  if (companionBytes === null)
    return {
      kind: 'unknown',
      reason: 'The projector memory allowance is unknown.',
    };

  const bytes = weightBytes + companionBytes;
  const sizing = { bytes, companionBytes, vramBudgetBytes: gpu.bytes };
  if (bytes <= gpu.bytes)
    return {
      kind: 'fits',
      reason: 'Likely fits on one GPU under the current memory budget.',
      ...sizing,
    };
  if (partialOffloadSupported === false)
    return {
      kind: 'exceeds',
      reason:
        'Exceeds the current GPU budget; the runtime does not support partial offload.',
      ...sizing,
    };
  if (partialOffloadSupported !== true)
    return {
      kind: 'unknown',
      reason:
        'Exceeds the current GPU budget; partial offload support is not confirmed.',
      ...sizing,
    };

  const available = host.ram_available_mib;
  const total = host.ram_total_mib;
  if (
    !positive(total) ||
    typeof available !== 'number' ||
    available < 0 ||
    available > total ||
    !Number.isFinite(available)
  )
    return {
      kind: 'unknown',
      reason:
        'Exceeds the current GPU budget; available system RAM is unknown.',
      ...sizing,
    };

  const reserve =
    typeof ramHeadroomMiB === 'number' && Number.isFinite(ramHeadroomMiB)
      ? Math.max(0, ramHeadroomMiB)
      : 4096;
  const ramBudgetBytes =
    Math.max(
      0,
      available - Math.ceil(reserve + Math.max(1024, available * 0.15)),
    ) * mib;
  // Keep the entire projector allowance on the GPU; only weights can be
  // partially offloaded in this estimate.
  if (companionBytes > gpu.bytes || bytes - gpu.bytes > ramBudgetBytes)
    return {
      kind: 'exceeds',
      reason:
        'Exceeds the current GPU and system RAM budgets even with partial offload.',
      ...sizing,
      ramBudgetBytes,
    };
  return {
    kind: 'offload',
    reason:
      'May fit with partial CPU offload; GPU-only does not fit the current budget.',
    ...sizing,
    ramBudgetBytes,
  };
}

/** Separate CPU-only guidance for Suggest; the existing GPU badge remains a GPU estimate. */
export function repositoryCpuSuggestionFit(
  row: WeightRow,
  dependencies: readonly Dependency[],
  host?: HostSnapshot | null,
  {
    ramHeadroomMiB,
    sampleSeconds = 2,
    now = Date.now(),
  }: RepositoryWeightFitOptions = {},
): RepositoryWeightFit | undefined {
  const available = host?.ram_available_mib;
  const total = host?.ram_total_mib;
  if (
    !host?.gpus ||
    host.gpus.length ||
    host.stale ||
    host.pressure ||
    !positive(host.ts) ||
    now / 1000 - host.ts > Math.max(10, 2 * sampleSeconds) ||
    !positive(total) ||
    !positive(available) ||
    available > total ||
    row.type !== 'Model weights' ||
    !row.complete ||
    !positive(row.size) ||
    !row.files.length ||
    row.files.some(
      (file) => !positive(file.size) || !/\.gguf$/i.test(file.name),
    )
  )
    return;
  const companionBytes = projectorBudget(dependencies, row.id);
  if (companionBytes === null) return;
  const ramBudgetBytes =
    Math.max(
      0,
      available -
        Math.max(1024, available * 0.15) -
        (Number.isFinite(ramHeadroomMiB) ? Math.max(0, ramHeadroomMiB!) : 1024),
    ) * mib;
  const bytes = row.size + companionBytes;
  return {
    kind: bytes <= ramBudgetBytes ? 'fits' : 'exceeds',
    reason:
      bytes <= ramBudgetBytes
        ? 'Likely fits in available system RAM with a CPU engine. Context size and performance are not measured.'
        : 'Exceeds the current CPU-only memory budget.',
    bytes,
    companionBytes,
    ramBudgetBytes,
  };
}
