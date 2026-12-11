import { FieldSet, FieldLegend } from '@/components/ui/field';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Field } from './ui';
import { AudioLines, Image, Type, Video } from 'lucide-react';
import { CompanionFiles } from '@/components/companion-files';
import { DraftTokenRange } from './DraftTokenRange';
import { SpeculationControls } from './SpeculationControls';
import {
  companionOptions,
  hasEmbeddedMtp,
  selectMtp,
} from './companion-options';
import type {
  Artifact,
  CapabilityPreview,
  DeploymentDraft,
  JsonValue,
  RuntimeField,
} from './types';

const modalities = [
  { key: 'text', label: 'Text', Icon: Type },
  { key: 'image', label: 'Images', Icon: Image },
  { key: 'audio', label: 'Audio', Icon: AudioLines },
  { key: 'video', label: 'Video', Icon: Video },
] as const;

function CapabilityStrip({
  model,
  value,
  schema,
  projector,
  projectors,
  allowProjectorPath,
  preview,
  change,
}: {
  model?: Artifact;
  value: DeploymentDraft;
  schema: Record<string, RuntimeField>;
  projector: string;
  projectors: ReturnType<typeof companionOptions>['projectors'];
  allowProjectorPath: boolean;
  preview?: CapabilityPreview;
  change: (path: string) => void;
}) {
  const discovered = model?.discovered_capabilities;
  const evidence = (key: string) =>
    preview?.model[key]?.status ?? discovered?.findings?.[key]?.status;
  const declared = value.catalog?.model?.capabilities;
  const mediaFile = model?.metadata?.projector;
  const visionFile =
    mediaFile &&
    (!mediaFile.modalities?.length || mediaFile.modalities.includes('image'));
  const hasImageFile = Boolean(
    visionFile ||
    model?.companion_files?.some(
      (file) => file.role === 'projector' && !mediaFile?.modalities?.length,
    ),
  );
  const hasAudioFile = Boolean(mediaFile?.modalities?.includes('audio'));
  const inputs = new Set([
    ...(declared?.input ?? []),
    ...(discovered?.input ?? []),
  ]);
  const outputs = new Set([
    ...(declared?.output ?? []),
    ...(discovered?.output ?? []),
  ]);
  const outputNames = modalities
    .filter(
      ({ key }) =>
        outputs.has(key) || evidence('output_' + key) === 'supported',
    )
    .map(({ label }) => label);
  const capabilities = [
    [
      'Tools',
      declared?.tools === true ||
        discovered?.tools === true ||
        evidence('tools') === 'supported',
    ],
    [
      'Reasoning',
      declared?.reasoning === true ||
        (typeof declared?.reasoning === 'object' &&
          declared.reasoning.supported) ||
        evidence('reasoning') === 'supported',
    ],
    [
      'Decisions',
      discovered?.decision_model || evidence('decisions') === 'supported',
    ],
  ] as const;
  const knownCapabilities = capabilities.filter(([, available]) => available);
  return (
    <section
      aria-label="Model capabilities"
      className="grid min-w-0 gap-3 border-t pt-3"
    >
      <div className="grid gap-2">
        <h3 className="text-xs font-semibold text-muted-foreground">Inputs</h3>
        <div className="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4">
          {modalities.map(({ key, label, Icon }) => {
            const status = evidence('input_' + key);
            const advertised = status === 'supported' || inputs.has(key);
            const companion =
              key === 'image'
                ? hasImageFile || Boolean(projector && !hasAudioFile)
                : key === 'audio'
                  ? hasAudioFile
                  : false;
            const editable = Boolean(
              schema.mmproj &&
              status !== 'unsupported' &&
              ((key === 'image' && (companion || advertised)) ||
                (key === 'audio' && companion)),
            );
            // A file may be chosen without declaring live inference verified.
            if (editable)
              return (
                <CompanionFiles
                  key={key}
                  model={model}
                  role="projector"
                  selection={{
                    path: projector,
                    linked: projectors,
                    allowPath: allowProjectorPath,
                    modality: key === 'audio' ? 'Audio' : 'Images',
                  }}
                  selected={change}
                />
              );
            const observed = preview?.effective['input_' + key]?.status;
            const labelState =
              status === 'unsupported'
                ? 'Unsupported'
                : observed === 'supported'
                  ? 'Ready'
                  : key === 'text' && advertised
                    ? 'Built in'
                    : advertised
                      ? 'Advertised'
                      : 'Not verified';
            return (
              <div
                key={key}
                className="flex min-w-0 items-start gap-2 bg-card p-2.5"
              >
                <Icon
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs text-muted-foreground">
                    {labelState}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-2">
        <div>
          <h3 className="text-xs font-semibold text-muted-foreground">
            Output modalities
          </h3>
          <p className="mt-1 text-sm">
            {outputNames.join(' · ') || 'Not verified'}
          </p>
        </div>
        <div>
          <h3 className="text-xs font-semibold text-muted-foreground">
            Capabilities
          </h3>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {knownCapabilities.length ? (
              knownCapabilities.map(([label]) => (
                <span
                  key={label}
                  className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-foreground"
                >
                  {label}
                </span>
              ))
            ) : (
              <span className="text-sm">Not verified</span>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function ModelCompanions({
  model,
  models,
  value,
  schema,
  change,
  allowProjectorPath = false,
  showCapabilities = false,
  preview,
}: {
  model?: Artifact;
  models: Artifact[];
  value: DeploymentDraft;
  schema: Record<string, RuntimeField>;
  change: (value: DeploymentDraft) => void;
  allowProjectorPath?: boolean;
  showCapabilities?: boolean;
  preview?: CapabilityPreview;
}) {
  const { projectors, heads } = companionOptions(model, models);
  const config = value.config;
  const projector = typeof config.mmproj === 'string' ? config.mmproj : '';
  const path = String(
    config['spec-draft-model'] || config['model-draft'] || '',
  );
  const type = config['spec-type'];
  const head =
    type === 'none'
      ? ''
      : path || (type === 'draft-mtp' ? 'embedded' : type ? 'configured' : '');
  const embedded = hasEmbeddedMtp(model);
  const draftKey = schema['spec-draft-model']
    ? 'spec-draft-model'
    : 'model-draft';
  return (
    <>
      {showCapabilities && model && (
        <CapabilityStrip
          model={model}
          value={value}
          schema={schema}
          projector={projector}
          projectors={projectors}
          allowProjectorPath={allowProjectorPath}
          preview={preview}
          change={(path) => {
            const next = { ...config };
            if (path) next.mmproj = path;
            else delete next.mmproj;
            change({ ...value, config: next });
          }}
        />
      )}
      {!!schema['spec-type']?.choices?.length && (
        <SpeculationControls
          model={model}
          models={models}
          config={config}
          schema={schema}
          change={(config) => change({ ...value, config })}
        />
      )}
      {schema['spec-type'] && !schema['spec-type'].choices?.length && (
        <FieldSet className="model-settings-group">
          <FieldLegend>MTP</FieldLegend>
          <Field label="MTP head">
            <NativeSelect
              value={head}
              onChange={(e) =>
                change({
                  ...value,
                  config: selectMtp(config, e.target.value, draftKey),
                })
              }
            >
              <NativeSelectOption value="">None</NativeSelectOption>
              {embedded && (
                <NativeSelectOption value="embedded">
                  Embedded
                </NativeSelectOption>
              )}
              {head === 'embedded' && !embedded && (
                <NativeSelectOption value="embedded" disabled>
                  Configured embedded head (metadata unavailable)
                </NativeSelectOption>
              )}
              {head === 'configured' && (
                <NativeSelectOption value="configured" disabled>
                  Configured speculative decoding
                </NativeSelectOption>
              )}
              {path && !heads.some((h) => h.path === path) && (
                <NativeSelectOption value={path}>
                  Configured head (not in matching inventory)
                </NativeSelectOption>
              )}
              {(schema['spec-draft-model'] || schema['model-draft']) &&
                heads.map((h) => (
                  <NativeSelectOption key={h.path} value={h.path}>
                    {h.name}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </Field>
          <CompanionFiles
            role="draft-head"
            model={model}
            selected={(path) =>
              change({ ...value, config: selectMtp(config, path, draftKey) })
            }
          />
        </FieldSet>
      )}
    </>
  );
}

/** Draft-token bounds. Rendered inside the card's single advanced disclosure. */
export function MtpTuning({
  schema,
  value,
  change,
  disabled = false,
}: {
  schema: Record<string, RuntimeField>;
  value: Record<string, JsonValue>;
  change: (value: Record<string, JsonValue>) => void;
  disabled?: boolean;
}) {
  const keys: [string, string] | undefined =
    schema['spec-draft-n-min'] && schema['spec-draft-n-max']
      ? ['spec-draft-n-min', 'spec-draft-n-max']
      : schema['draft-min'] && schema['draft-max']
        ? ['draft-min', 'draft-max']
        : undefined;
  if (!keys) return null;
  return (
    <DraftTokenRange
      schema={schema}
      value={value}
      keys={keys}
      disabled={disabled}
      change={change}
    />
  );
}
