import type { CatalogFiles, HostSnapshot } from './types/index';
import type { Variant } from './variants';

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
    (item) => item.suggested && (matches(item) || !item.matched_weights),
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

export function recommendVariant(
  variants: Variant[],
  dependencies: Dependency[],
  budgetBytes: number,
) {
  const projectors = dependencies.filter(
    (item) => !item.kind || item.kind === 'projector',
  );
  const possible = variants.flatMap((v) => {
    if (v.format !== 'GGUF' || !v.complete || !positive(v.bytes)) return [];
    const { options, recommended } = projectorForBuild(projectors, v.id);
    // With several plausible companions budget for the biggest one, but
    // leave the actual choice to the user. Never add the same file twice.
    const companions = recommended
      ? [recommended]
      : options.length
        ? options
        : projectors;
    if (
      companions.some((item) => !positive(item.size)) ||
      dependencies.some(
        (item) =>
          item.kind === 'projector-candidate' &&
          (!item.matched_weights?.length ||
            item.matched_weights.includes(v.id)),
      )
    )
      return [];
    const companionBytes = Math.max(0, ...companions.map((item) => item.size!));
    return [{ id: v.id, bytes: v.bytes, companionBytes }];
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
