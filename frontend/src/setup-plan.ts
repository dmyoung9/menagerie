import type {
  Artifact,
  HostSnapshot,
  Runtime,
  RuntimeField,
  ResourcePreviewMember,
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
  schema: Record<string, RuntimeField>;
  config: DeploymentDraft['config'];
  slots: number;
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
