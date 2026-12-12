import { hubTaskLabels } from './discover-task-data';

export type ModelSummary = {
  id: string;
  tags?: string[] | null;
  formats?: string[];
  pipeline_tag?: string | null;
  likes?: number | null;
  downloads?: number | null;
  capabilities?: { decision_model?: boolean | null } | null;
};

export function publisherAvatarUrl(publisher: string, modelName?: string) {
  return modelName && /^[a-z0-9][a-z0-9_-]*$/i.test(publisher)
    ? 'https://huggingface.co/api/avatars/' + encodeURIComponent(publisher)
    : undefined;
}
function formatTags(row: ModelSummary) {
  return ['GGUF', 'Safetensors', 'MLX', 'AWQ', 'GPTQ', 'FP8'].filter(
    (tag) =>
      row.formats?.includes(tag) ||
      row.tags?.some((value) => value.toLowerCase() === tag.toLowerCase()) ||
      new RegExp(`(?:^|[-_/])${tag}(?:$|[-_/])`, 'i').test(row.id),
  );
}

export function modelMetadata(row: ModelSummary) {
  const task = row.pipeline_tag || '';
  const taskLabel = Object.hasOwn(hubTaskLabels, task)
    ? hubTaskLabels[task as keyof typeof hubTaskLabels]
    : undefined;
  const formats = formatTags(row);

  return {
    task,
    taskLabel,
    formats,
    decision: row.capabilities?.decision_model,
  };
}
