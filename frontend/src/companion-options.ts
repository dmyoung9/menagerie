import type { Artifact, JsonValue } from './types/index.ts';

export type CompanionOption = {
  name: string;
  path: string;
  modalities?: string[];
};

export function hasEmbeddedMtp(model?: Artifact): boolean {
  const meta = model?.metadata || {};
  const count = Number(meta[`${model?.architecture}.nextn_predict_layers`]);
  const layers = Number(meta[`${model?.architecture}.block_count`]);
  // A head-only file can also carry nextn metadata; it is not an embedded head.
  return (
    model?.format === 'gguf' &&
    count > 0 &&
    layers > count &&
    meta['menagerie.mtp_tensor_layout'] !== 'head-only'
  );
}

export function isStandaloneGguf(model: Artifact): boolean {
  if (model.format !== 'gguf' || !model.architecture) return false;
  if (/-(?:assist(?:ant)?|eagle3|mtp|dflash)$/.test(model.architecture))
    return false;
  const metadata = model.metadata ?? {};
  if (metadata['menagerie.mtp_tensor_layout'] === 'head-only') return false;
  const n = Number(metadata[`${model.architecture}.nextn_predict_layers`]);
  return !(
    n > 0 && Number(metadata[`${model.architecture}.block_count`]) === n
  );
}

export function companionOptions(
  model: Artifact | undefined,
  models: Artifact[],
) {
  const projectors: CompanionOption[] = [];
  const heads: CompanionOption[] = [];
  const add = (list: CompanionOption[], option: CompanionOption) => {
    if (option.path && !list.some((o) => o.path === option.path))
      list.push(option);
  };
  if (model?.metadata?.projector) add(projectors, model.metadata.projector);
  if (model?.metadata?.draft_head) add(heads, model.metadata.draft_head);
  for (const candidate of models) {
    // A pinned source association, not a similar filename, establishes matching.
    if (
      !model?.repo ||
      !model.source_revision ||
      candidate.repo !== model.repo ||
      candidate.source_revision !== model.source_revision
    )
      continue;
    if (
      candidate.metadata?.projector &&
      candidate.architecture === model.architecture
    )
      add(projectors, candidate.metadata.projector);
    const meta = candidate.metadata || {};
    const arch = candidate.architecture;
    const nextn = Number(meta[`${arch}.nextn_predict_layers`]);
    const layers = Number(meta[`${arch}.block_count`]);
    const sameArchitecture =
      arch === model.architecture ||
      arch === `${model.architecture}-mtp` ||
      arch === `${model.architecture}-assistant`;
    const targetName = model.metadata?.['general.name'];
    const headName = meta['general.name'];
    const sameTarget =
      typeof targetName !== 'string' ||
      typeof headName !== 'string' ||
      targetName.toLowerCase() === headName.toLowerCase();
    if (
      candidate.id !== model.id &&
      candidate.format === 'gguf' &&
      candidate.local_path &&
      sameArchitecture &&
      sameTarget &&
      nextn > 0 &&
      (layers === nextn || meta['menagerie.mtp_tensor_layout'] === 'head-only')
    )
      add(heads, { name: candidate.name, path: candidate.local_path });
  }
  return { projectors, heads };
}

export function selectMtp(
  config: Record<string, JsonValue>,
  head: string,
  draftKey: string,
) {
  const next = { ...config };
  delete next['model-draft'];
  delete next['spec-draft-model'];
  next['spec-type'] = head ? 'draft-mtp' : 'none';
  if (head && head !== 'embedded') next[draftKey] = head;
  return next;
}

const speculationModes: Record<
  string,
  { label: string; kind: 'off' | 'mtp' | 'external' | 'lookup' }
> = {
  none: { label: 'Off', kind: 'off' },
  'draft-mtp': { label: 'Multi-token prediction (MTP)', kind: 'mtp' },
  'draft-simple': { label: 'Separate draft model', kind: 'external' },
  'draft-eagle3': { label: 'EAGLE-3 draft', kind: 'external' },
  'draft-dflash': { label: 'DFlash draft', kind: 'external' },
  'draft-dflash2': { label: 'DFlash2 draft', kind: 'external' },
  'draft-dspark': { label: 'DSpark draft', kind: 'external' },
  'draft-lilicorr': { label: 'LiliCorr draft', kind: 'external' },
  'ngram-simple': { label: 'N-gram lookup', kind: 'lookup' },
  'ngram-cache': { label: 'N-gram cache', kind: 'lookup' },
  'ngram-map-k': { label: 'N-gram key lookup', kind: 'lookup' },
  'ngram-map-k4v': { label: 'N-gram lookup, four candidates', kind: 'lookup' },
  'ngram-mod': { label: 'N-gram shared lookup', kind: 'lookup' },
};

export function speculationMode(key: string) {
  return Object.hasOwn(speculationModes, key)
    ? speculationModes[key]
    : undefined;
}

export function selectSpeculation(
  config: Record<string, JsonValue>,
  mode: string,
) {
  const next = { ...config };
  delete next['model-draft'];
  delete next['spec-draft-model'];
  if (mode) next['spec-type'] = mode;
  else delete next['spec-type'];
  return next;
}

export function usesDraftTokenRange(config: Record<string, JsonValue>) {
  const mode = config['spec-type'];
  if (typeof mode === 'string' && mode) {
    return mode.split(',').some((key) => {
      const kind = speculationMode(key)?.kind;
      return kind === 'mtp' || kind === 'external';
    });
  }
  return Boolean(config['spec-draft-model'] || config['model-draft']);
}
