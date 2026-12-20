import type {
  Artifact,
  HostSnapshot,
  Runtime,
  RuntimeField,
  ResourcePreviewMember,
  ResourcePreview,
  DeploymentDraft,
} from './types/index.ts';
import { artifactLimits } from './artifact-metadata.ts';
import { hasEmbeddedMtp } from './companion-options.ts';
import { allowedNumber } from './setup-suggestions.ts';
import { needsPrism } from './download-suggestion.ts';

export type DraftPlan = {
  model?: Artifact;
  runtime?: Runtime;
  host?: HostSnapshot;
  preview?: ResourcePreviewMember;
  budget?: ResourcePreview | null;
  schema: Record<string, RuntimeField>;
  config: DeploymentDraft['config'];
  slots: number;
  suggestedContext?: boolean;
  output?: number;
  setOutput?: (value: number) => void;
  setContext?: (value: number) => void;
  setEfforts?: (levels: string[]) => void;
};

export function contextTarget(plan: DraftPlan, ceiling: number) {
  const field = plan.schema['ctx-size'] ?? plan.schema['max-model-len'];
  const slots = plan.slots;
  if (!field || !Number.isSafeInteger(slots) || slots < 1) return;
  const tokens = Math.min(
    ceiling,
    artifactLimits(plan.model).context ?? Infinity,
    Math.floor(
      Math.min(
        field.max ?? Infinity,
        plan.preview?.recommendation?.context_recommended_max ?? Infinity,
      ) / slots,
    ),
  );
  if (
    Number.isSafeInteger(tokens) &&
    tokens > 0 &&
    allowedNumber(tokens * slots, field)
  )
    return tokens;
}

/** Model one device, not an imaginary pool combining all free VRAM and RAM.
 * Leave explicit/partial placement and missing component sizes to the user. */
export function contextBudget(plan: DraftPlan, now = Date.now()) {
  const { budget, preview, host, model, config, schema } = plan;
  const rate = preview?.estimate.kv_bytes_per_token;
  const bytes = preview?.estimate.file_size_bytes;
  if (
    !budget ||
    budget.members.length !== 1 ||
    !host?.ts ||
    host.stale ||
    host.pressure ||
    now / 1000 < host.ts ||
    now / 1000 - host.ts > Math.max(10, 2 * (budget.sample_seconds ?? 2)) ||
    !rate ||
    rate <= 0 ||
    !bytes ||
    bytes <= 0 ||
    !schema['ctx-size'] ||
    !model ||
    (config['gpu-layers'] !== undefined &&
      !['all', 0, -1, 'auto'].includes(config['gpu-layers'] as string | number))
  )
    return;
  const cpu =
    plan.runtime?.managed?.backend === 'cpu' ||
    schema['gpu-layers']?.cpu_only ||
    config['gpu-layers'] === 0;
  const gpu =
    host.gpus?.find((g) => g.index === preview.gpu) ??
    (preview.gpu == null && host.gpus?.length === 1 ? host.gpus[0] : undefined);
  const free = cpu ? host.ram_available_mib : gpu?.free_mib;
  const total = cpu ? host.ram_total_mib : gpu?.total_mib;
  const reserve = cpu
    ? budget.ram_headroom_mib
    : budget.gpus.find((g) => g.index === gpu?.index)?.headroom_mib;
  if (
    !free ||
    !total ||
    free <= 0 ||
    free > total ||
    reserve == null ||
    reserve < 0
  )
    return;
  let weights = bytes;
  for (const key of ['mmproj', 'model-draft', 'spec-draft-model']) {
    const path = config[key];
    if (!path) continue;
    const linked =
      key === 'mmproj' ? model.metadata?.projector : model.metadata?.draft_head;
    if (!linked || linked.path !== path) return;
    const matches = model.companion_files?.filter(
      (f) => f.name === linked.name && f.status === 'downloaded',
    );
    if (
      matches?.length !== 1 ||
      !matches[0].size_bytes ||
      matches[0].size_bytes <= 0
    )
      return;
    weights += matches[0].size_bytes;
  }
  const room =
    (free - reserve - Math.max(1024, free * 0.15)) * 2 ** 20 - weights;
  const capacity = Math.floor(room / rate / plan.slots / 512) * 512;
  const maximum = artifactLimits(model).context;
  if (!maximum || !Number.isSafeInteger(capacity)) return;
  const target = contextTarget(plan, Math.min(maximum, capacity));
  return {
    target: target && target > (plan.output ?? 0) ? target : undefined,
    cpu,
    rate,
  };
}

/** Use the current draft preview. Shards and inactive experts still occupy memory. */
export function setupAdvice(
  { model, runtime, host, preview, schema, config }: DraftPlan,
  now = Date.now(),
) {
  const notes: string[] = [];
  const meta = model?.metadata;
  const hf = meta?.config?.text_config ?? meta?.config;
  const experts = Number(
    meta?.[`${model?.architecture}.expert_count`] ??
      hf?.num_local_experts ??
      hf?.num_experts,
  );
  const weights = model?.weight_files ?? [];
  if (weights.some(needsPrism) && runtime?.managed?.source !== 'prism')
    notes.push(
      'This packing needs the PrismML llama.cpp fork. Check the selected engine before loading.',
    );
  if (
    hasEmbeddedMtp(model) &&
    schema['spec-type']?.choices?.includes('draft-mtp') &&
    !config['spec-type']
  )
    notes.push(
      'Choose embedded MTP in Draft settings to try faster decoding without another file.',
    );
  if (weights.length > 1)
    notes.push(
      'Count all weight shards together. Splitting files does not reduce the memory needed.',
    );
  const kv = preview?.estimate.kv_mib;
  const bytes = preview?.estimate.file_size_bytes ?? model?.size_bytes;
  const cpu =
    runtime?.managed?.backend === 'cpu' ||
    schema['gpu-layers']?.cpu_only ||
    config['gpu-layers'] === 0;
  const gpu =
    host?.gpus?.find((g) => g.index === preview?.gpu) ??
    (preview?.gpu == null && host?.gpus?.length === 1
      ? host.gpus[0]
      : undefined);
  const free = cpu ? host?.ram_available_mib : gpu?.free_mib;
  const total = cpu ? host?.ram_total_mib : gpu?.total_mib;
  if (
    !host?.ts ||
    host.stale ||
    host.pressure ||
    now / 1000 - host.ts > 10 ||
    now / 1000 < host.ts ||
    !free ||
    !total ||
    free > total ||
    !bytes
  )
    return [
      ...notes,
      'No reliable single-device budget. Check placement and memory before loading.',
    ];
  const weightMiB = bytes / 2 ** 20;
  const room = free - weightMiB;
  notes.push(
    `Weights: ${Math.ceil(weightMiB)} MiB. ${kv ? `Estimated KV cache: ${Math.ceil(kv)} MiB.` : 'KV cache size unknown.'} Free ${cpu ? 'RAM' : 'VRAM'}: ${Math.floor(free)} MiB before headroom, companions and runtime buffers.`,
  );
  if (room - (kv ?? 0) < Math.max(1024, free * 0.15)) {
    if (
      !cpu &&
      host.ram_available_mib &&
      host.ram_available_mib > Math.max(0, -room) + 4096
    ) {
      if (experts > 1 && (schema['cpu-moe'] || schema['n-cpu-moe']))
        notes.push(
          'For this MoE model, try moving experts to RAM. Inactive experts still need storage.',
        );
      else if (schema['gpu-layers'])
        notes.push(
          'Try fewer GPU layers to place part of the weights in RAM. Expect slower decoding.',
        );
    }
    if (
      kv &&
      ['cache-type-k', 'cache-type-v'].every(
        (key) =>
          schema[key]?.choices?.includes('q8_0') &&
          (config[key] ?? schema[key].default) === 'f16',
      )
    )
      notes.push(
        `Try Q8_0 for both caches (roughly ${Math.ceil((kv * 1.0625) / 2)} MiB instead of F16). Check flash attention support and quality.`,
      );
    if (
      schema['ubatch-size'] &&
      Number(
        config['ubatch-size'] ??
          schema['ubatch-size'].engine_default ??
          schema['ubatch-size'].default,
      ) > 128 &&
      allowedNumber(128, schema['ubatch-size']) &&
      Number(config['batch-size'] ?? schema['batch-size']?.default ?? 128) >=
        128
    )
      notes.push(
        'Try a physical batch of 128 to reduce prompt processing memory, at a possible throughput cost.',
      );
    notes.push(
      'For one user, try one request slot and a shorter context first.',
    );
  }
  return notes;
}
