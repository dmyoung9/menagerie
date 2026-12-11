import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Capabilities } from './Capabilities';
import { CapabilityIntelligence } from './CapabilityIntelligence';
import { FieldSet, FieldLegend } from '@/components/ui/field';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Dialog, Field } from './ui';
import {
  AudioLines,
  GitBranch,
  Image,
  SlidersHorizontal,
  Type,
  Video,
} from 'lucide-react';
import { CompanionFiles } from '@/components/companion-files';
import { DraftTokenRange } from './DraftTokenRange';
import { SpeculationControls } from './SpeculationControls';
import {
  companionOptions,
  hasEmbeddedMtp,
  selectMtp,
  speculationMode,
  usesDraftTokenRange,
} from './companion-options';
import type {
  Artifact,
  CapabilityPreview,
  DeploymentDraft,
  JsonValue,
  ModelCatalog,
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
  actions,
  change,
}: {
  model?: Artifact;
  value: DeploymentDraft;
  schema: Record<string, RuntimeField>;
  projector: string;
  projectors: ReturnType<typeof companionOptions>['projectors'];
  allowProjectorPath: boolean;
  preview?: CapabilityPreview;
  actions?: ReactNode;
  change: (path: string) => void;
}) {
  const discovered = model?.discovered_capabilities;
  const evidence = (key: string) =>
    preview?.model[key]?.status ?? discovered?.findings?.[key]?.status;
  const declared = value.catalog?.model?.capabilities;
  const mediaFile = model?.metadata?.projector;
  const hasFileModality = (kind: string) =>
    mediaFile?.modalities?.some(
      (mode) => mode === kind || mode === 'input_' + kind,
    );
  const visionFile =
    mediaFile && (!mediaFile.modalities?.length || hasFileModality('image'));
  const hasImageFile = Boolean(
    visionFile ||
    model?.companion_files?.some(
      (file) => file.role === 'projector' && !mediaFile?.modalities?.length,
    ),
  );
  const hasAudioFile = Boolean(hasFileModality('audio'));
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
        (key !== 'video' &&
          preview?.effective['output_' + key]?.status === 'supported') ||
        (key === 'text' &&
          (outputs.has(key) || evidence('output_text') === 'supported')),
    )
    .map(({ label }) => label);
  const inputTiles = modalities.flatMap<
    (typeof modalities)[number] & { editable: boolean }
  >((modality) => {
    const { key } = modality;
    const effective = preview?.effective['input_' + key];
    const reported = effective?.status === 'supported';
    if (key === 'video') {
      const editable = Boolean(schema.mmproj && preview?.video_setup);
      return editable || reported ? [{ ...modality, editable }] : [];
    }
    const status = evidence('input_' + key);
    const companion =
      key === 'image'
        ? hasImageFile || Boolean(projector && !hasAudioFile)
        : key === 'audio' && hasAudioFile;
    const editable = Boolean(
      schema.mmproj &&
      status !== 'unsupported' &&
      key !== 'text' &&
      (companion || (key === 'image' && status === 'supported')),
    );
    if (
      editable ||
      reported ||
      (key === 'text' && status !== 'unsupported' && inputs.has(key))
    ) {
      return [{ ...modality, editable }];
    }
    return [];
  });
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
  ] as const;
  const knownCapabilities = capabilities.filter(([, available]) => available);
  const nativeType = model?.architecture
    ? model.metadata?.[`${model.architecture}.decision.type`]
    : undefined;
  const hasDecisionType =
    typeof nativeType === 'string' &&
    nativeType !== '' &&
    nativeType !== 'none';
  const canShowDecisions =
    preview?.effective.decisions?.status === 'supported' ||
    (preview?.effective.decisions?.status !== 'unsupported' && hasDecisionType);
  return (
    <section
      aria-label="Model capabilities"
      className="grid min-w-0 gap-2.5 rounded-lg border bg-muted/10 p-3"
    >
      {inputTiles.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-xs font-semibold text-muted-foreground">
            Inputs
          </h3>
          <div
            className={`grid min-w-0 gap-px overflow-hidden rounded-lg border bg-border ${
              inputTiles.length === 1
                ? 'grid-cols-1'
                : inputTiles.length === 2
                  ? 'grid-cols-2'
                  : inputTiles.length === 3
                    ? 'grid-cols-3'
                    : 'grid-cols-2 sm:grid-cols-4'
            }`}
          >
            {inputTiles.map(({ key, label, Icon, editable }) => {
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
                      modality: label === 'Text' ? 'Images' : label,
                    }}
                    selected={change}
                  />
                );
              return (
                <div
                  key={key}
                  className="flex min-w-0 items-start gap-2 bg-card p-2"
                >
                  <Icon
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium">{label}</span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {(outputNames.length > 0 ||
        knownCapabilities.length > 0 ||
        canShowDecisions) && (
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          {outputNames.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold text-muted-foreground">
                Output modalities
              </h3>
              <p className="mt-1 text-sm">{outputNames.join(' · ')}</p>
            </div>
          )}
          {(knownCapabilities.length > 0 || canShowDecisions) && (
            <div>
              <h3 className="text-xs font-semibold text-muted-foreground">
                Capabilities
              </h3>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {knownCapabilities.map(([label]) => (
                  <span
                    key={label}
                    className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-foreground"
                  >
                    {label}
                  </span>
                ))}
                {canShowDecisions && (
                  <span className="rounded-full border px-2 py-0.5 text-xs text-foreground">
                    Decisions
                    {preview?.effective.decisions?.status === 'supported' && (
                      <span className="text-muted-foreground">
                        {' '}
                        · System One
                      </span>
                    )}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {actions && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-2">
          {actions}
        </div>
      )}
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
  declarations,
}: {
  model?: Artifact;
  models: Artifact[];
  value: DeploymentDraft;
  schema: Record<string, RuntimeField>;
  change: (value: DeploymentDraft) => void;
  allowProjectorPath?: boolean;
  showCapabilities?: boolean;
  preview?: CapabilityPreview;
  declarations?: {
    catalog: ModelCatalog;
    change: (catalog: ModelCatalog) => void;
    valid: (key: string, ok: boolean) => void;
  };
}) {
  const { projectors, heads } = companionOptions(model, models);
  const saved = value.config;
  const [draft, setDraft] = useState<DeploymentDraft['config']>({});
  const config = draft;
  const effectiveType = saved['spec-type'];
  const projector = typeof saved.mmproj === 'string' ? saved.mmproj : '';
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
  const [panel, setPanel] = useState<'draft' | 'declarations' | null>(null);
  const draftAvailable = Boolean(
    schema['spec-type'] || schema['spec-draft-model'] || schema['model-draft'],
  );
  const actions = (draftAvailable || declarations) && (
    <>
      {draftAvailable && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setDraft(saved);
            setPanel('draft');
          }}
          aria-haspopup="dialog"
        >
          <GitBranch aria-hidden="true" size={14} />
          Draft settings
          <span className="text-muted-foreground">
            ·{' '}
            {typeof effectiveType === 'string' && effectiveType
              ? (speculationMode(effectiveType)?.label ?? effectiveType)
              : 'Engine default'}
          </span>
        </Button>
      )}
      {declarations && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setPanel('declarations')}
          aria-haspopup="dialog"
        >
          <SlidersHorizontal aria-hidden="true" size={14} /> Client declarations
        </Button>
      )}
    </>
  );
  const draftControls = (
    <div className="grid gap-4">
      {!!schema['spec-type']?.choices?.length && (
        <SpeculationControls
          model={model}
          models={models}
          config={config}
          schema={schema}
          change={setDraft}
        />
      )}
      {schema['spec-type'] && !schema['spec-type'].choices?.length && (
        <FieldSet className="model-settings-group">
          <FieldLegend>MTP</FieldLegend>
          <Field label="MTP head">
            <NativeSelect
              value={head}
              onChange={(e) =>
                setDraft(selectMtp(config, e.target.value, draftKey))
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
            selected={(path) => setDraft(selectMtp(config, path, draftKey))}
          />
        </FieldSet>
      )}
      {usesDraftTokenRange(config) && (
        <MtpTuning schema={schema} value={config} change={setDraft} />
      )}
    </div>
  );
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
          actions={actions}
          change={(path) => {
            const next = { ...saved };
            if (path) next.mmproj = path;
            else delete next.mmproj;
            change({ ...value, config: next });
          }}
        />
      )}
      {panel === 'draft' && (
        <Dialog
          title="Draft settings"
          close={() => setPanel(null)}
          guardChanges={false}
        >
          {draftControls}
          <div className="mt-4 flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => setPanel(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={invalidDraftRange(schema, config)}
              onClick={() => {
                change({ ...value, config });
                setPanel(null);
              }}
            >
              Done
            </Button>
          </div>
        </Dialog>
      )}
      {panel === 'declarations' && declarations && (
        <Dialog
          title="Client declarations"
          close={() => setPanel(null)}
          guardChanges={false}
        >
          <div className="grid gap-4">
            <p className="text-sm text-muted-foreground">
              These settings tell clients what to send. They do not attach files
              or add support to a model.
            </p>
            <Capabilities
              {...declarations}
              showOutputLimit={false}
              imageInputUnavailable={
                schema.mmproj && !projector
                  ? 'Select a projector from Images first.'
                  : undefined
              }
            />
            {preview && (
              <details>
                <summary>Model and engine evidence</summary>
                <CapabilityIntelligence preview={preview} />
              </details>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}

function draftTokenKeys(
  schema: Record<string, RuntimeField>,
): [string, string] | undefined {
  if (schema['spec-draft-n-min'] && schema['spec-draft-n-max'])
    return ['spec-draft-n-min', 'spec-draft-n-max'];
  if (schema['draft-min'] && schema['draft-max'])
    return ['draft-min', 'draft-max'];
}

function invalidDraftRange(
  schema: Record<string, RuntimeField>,
  config: DeploymentDraft['config'],
) {
  const keys = draftTokenKeys(schema);
  if (!keys || !usesDraftTokenRange(config)) return false;
  const [min, max] = keys.map((key) =>
    typeof config[key] === 'number'
      ? Number(config[key])
      : schema[key].engine_default,
  );
  return (
    keys.some((key) => {
      const value = config[key];
      const field = schema[key];
      return (
        typeof value === 'number' &&
        (!Number.isSafeInteger(value) ||
          value < (field.min ?? 0) ||
          value > (field.max ?? 1048576))
      );
    }) ||
    (min !== undefined && max !== undefined && min > max)
  );
}

/** Draft-token bounds are edited with the file and mode. */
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
  const keys = draftTokenKeys(schema);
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
