import type { Artifact } from './types';

const shapes = {
  qwen35moe: { blocks: 41, dense: 0, experts: 256, picks: 8, flag: null },
  lfm2moe: {
    blocks: 24,
    dense: 2,
    experts: 32,
    picks: 4,
    flag: 'menagerie-expert-lfm2moe',
  },
  'gpt-oss': {
    blocks: 24,
    dense: 0,
    experts: 32,
    picks: 4,
    flag: 'menagerie-expert-gpt-oss',
  },
};

export function expertCaptureModel(artifact?: Artifact, flags: string[] = []) {
  const arch = artifact?.architecture;
  if (arch !== 'qwen35moe' && arch !== 'lfm2moe' && arch !== 'gpt-oss')
    return false;
  const shape = shapes[arch];
  const meta = artifact?.metadata;
  return (
    (!shape.flag || flags.includes(shape.flag)) &&
    meta?.[`${arch}.block_count`] === shape.blocks &&
    meta?.[`${arch}.expert_count`] === shape.experts &&
    meta?.[`${arch}.expert_used_count`] === shape.picks &&
    (meta?.[`${arch}.leading_dense_block_count`] ?? 0) === shape.dense
  );
}
