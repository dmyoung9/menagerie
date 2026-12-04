import type {
  Artifact,
  CapabilityPreview,
  ModelCapabilities,
} from './types/index.ts';

export function deploymentName(
  artifact: Artifact | undefined,
  used: string[],
): string {
  if (!artifact) return '';
  const candidates = [
    artifact.metadata?.['general.name'],
    artifact.name,
    artifact.repo?.split('/').at(-1),
  ];
  const base =
    candidates
      .find(
        (v): v is string =>
          typeof v === 'string' &&
          Boolean(v.trim()) &&
          !/^(hf|huggingface|model|[0-9a-f]{32,})$/i.test(v.trim()),
      )
      ?.trim()
      .replace(/\.(gguf|safetensors)$/i, '') || 'New deployment';
  const existing = new Set(used.map((x) => x.toLowerCase()));
  let name = base;
  for (let n = 2; existing.has(name.toLowerCase()); n++)
    name = base + ' (' + n + ')';
  return name;
}

export function detectedCapabilities(
  artifact: Artifact | undefined,
  preview: CapabilityPreview | undefined,
  hasProjector: boolean,
  supportsProjector: boolean,
  selectedDownloadedProjector = false,
): ModelCapabilities {
  const found = artifact?.discovered_capabilities;
  const model = preview?.model || found?.findings || {};
  const effective = preview?.effective || {};
  function supports(key: string, fallback = false) {
    const applied = effective[key];
    if (applied?.status === 'unsupported') return false;
    if (applied?.status === 'supported') return true;
    if (model[key]?.status === 'supported') return true;
    if (model[key]?.status === 'unsupported') return false;
    return fallback;
  }
  const modalities = ['image', 'audio', 'video'];
  const input = [
    'text',
    ...modalities.filter((kind) => {
      const known = supports(
        'input_' + kind,
        Boolean(found?.input?.includes(kind)) ||
          (kind === 'image' &&
            selectedDownloadedProjector &&
            !artifact?.metadata?.projector?.modalities?.length),
      );
      // Media findings still describe the model when the required projector
      // hasn't been attached. Don't advertise them through this deployment.
      return supportsProjector
        ? hasProjector && known
        : kind !== 'image' && known;
    }),
  ];
  const output = [
    'text',
    ...modalities.filter(
      (kind) =>
        supports('output_' + kind) &&
        (kind !== 'audio' || !supportsProjector || hasProjector),
    ),
  ];
  const templateSupport = (key: string, fallback: boolean) =>
    effective[key]?.evidence.some((e) =>
      e.detail.startsWith('Selected deployment template:'),
    )
      ? effective[key].status === 'supported' || effective[key].value === true
      : supports(key, fallback);
  const reasoning = found?.reasoning;
  return {
    input,
    output,
    tools: templateSupport('tools', found?.tools === true),
    reasoning: templateSupport(
      'reasoning',
      typeof reasoning === 'object' ? reasoning.supported : reasoning === true,
    ),
  };
}

export function capabilityOverrides(
  baseline: ModelCapabilities,
  edited: Partial<ModelCapabilities>,
): Partial<ModelCapabilities> {
  return Object.fromEntries(
    Object.entries(edited).filter(
      ([key, value]) =>
        JSON.stringify(value) !==
        JSON.stringify(baseline[key as keyof ModelCapabilities]),
    ),
  );
}
