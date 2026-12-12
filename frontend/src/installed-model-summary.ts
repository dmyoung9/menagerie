import { modelMetadata, publisherAvatarUrl } from './model-summary-data';
import { quantization } from './variants';
import type { Artifact, Deployment } from './types';

export const installedModelGroupKey = (model: Artifact) =>
  model.repo ? `${model.source}:${model.repo}` : model.id;

export function savedDeploymentCounts(deployments: Deployment[]) {
  const counts = new Map<string, number>();
  for (const deployment of deployments) {
    const artifact =
      deployment.profile_snapshot?.artifact_id ?? deployment.artifact_id;
    counts.set(artifact, (counts.get(artifact) ?? 0) + 1);
  }
  return counts;
}

export function countInstalledDeployments(
  models: Artifact[],
  counts: ReadonlyMap<string, number>,
) {
  return models.reduce(
    (total, model) =>
      total + (model.storage_missing?.length ? 0 : (counts.get(model.id) ?? 0)),
    0,
  );
}

export function quantLabel(model: Artifact) {
  const { quant, suffix } = quantization(model.name);
  if (quant !== 'Other / default')
    return suffix === 'None' ? quant : quant + '_' + suffix;
  const stored = (model.quantization_label || model.quantization)
    ?.trim()
    .toUpperCase();
  return stored && !/^(?:\d+|UNKNOWN|DEFAULT|OTHER)$/.test(stored)
    ? stored.replace(/^FP16$/, 'F16')
    : undefined;
}

export function installedModelSummary(models: Artifact[]) {
  const installed = models.filter((model) => !model.storage_missing?.length);
  const representative = installed[0] ?? models[0];
  const modelId = representative.repo || representative.name;
  const upstream =
    representative.source === 'huggingface' && representative.repo;
  const [publisher, displayName] = upstream ? upstream.split('/', 2) : [];
  const publisherName = publisher || (upstream ? 'Hugging Face' : 'Local file');
  const name = displayName || modelId;
  const avatar = publisher && publisherAvatarUrl(publisher, displayName);
  const taskTags = new Set(
    installed
      .map((model) => model.metadata?.pipeline_tag)
      .filter(
        (value): value is string => typeof value === 'string' && Boolean(value),
      ),
  );
  const summary = {
    id: modelId,
    formats: [
      ...new Set(
        (installed.length ? installed : models).map((model) =>
          model.format.toLowerCase() === 'safetensors'
            ? 'Safetensors'
            : model.format.toUpperCase(),
        ),
      ),
    ],
    pipeline_tag:
      upstream && taskTags.size === 1 ? [...taskTags][0] : undefined,
  };
  const metadata = { ...modelMetadata(summary), formats: summary.formats };
  const quants = installed.map((model) => {
    const label = quantLabel(model);
    if (label) return label;
    const type = model.quantization?.trim();
    return model.format === 'gguf' && type && /^\d+$/.test(type)
      ? 'gguf-type:' + String(Number(type))
      : undefined;
  });
  const quantizationCount = quants.every(Boolean)
    ? new Set(quants).size
    : undefined;
  const missing = models.length - installed.length;
  return {
    installed,
    representative,
    modelId,
    name,
    publisherName,
    avatar,
    summary,
    metadata,
    quantizationCount,
    missing,
  };
}
