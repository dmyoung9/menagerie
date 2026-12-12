import { FieldSet, FieldLegend } from '@/components/ui/field';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { Field } from './ui';
import { Input } from '@/components/ui/input';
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
  DeploymentDraft,
  JsonValue,
  RuntimeField,
} from './types';

export function ModelCompanions({
  model,
  models,
  value,
  schema,
  change,
  allowProjectorPath = false,
}: {
  model?: Artifact;
  models: Artifact[];
  value: DeploymentDraft;
  schema: Record<string, RuntimeField>;
  change: (value: DeploymentDraft) => void;
  allowProjectorPath?: boolean;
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
      {schema.mmproj && (
        <FieldSet className="model-settings-group">
          <FieldLegend className={allowProjectorPath ? 'sr-only' : undefined}>
            Multimodal
          </FieldLegend>
          <Field label="Projector">
            <ChoicePicker
              label="Projector"
              value={projector}
              onValueChange={(pickedValue) => {
                const next = { ...config };
                if (pickedValue) next.mmproj = pickedValue;
                else delete next.mmproj;
                change({ ...value, config: next });
              }}
            >
              <PickerOption value="">None</PickerOption>
              {projector && !projectors.some((p) => p.path === projector) && (
                <PickerOption value={projector}>
                  Configured projector (not in matching inventory)
                </PickerOption>
              )}
              {projectors.map((p) => (
                <PickerOption key={p.path} value={p.path}>
                  {p.name}
                </PickerOption>
              ))}
            </ChoicePicker>
          </Field>
          {allowProjectorPath && (
            <details>
              <summary>Use a projector file on this computer</summary>
              <Field label="Projector file path">
                <Input
                  value={projector}
                  placeholder="/path/to/mmproj.gguf"
                  onChange={(event) => {
                    const next = { ...config };
                    if (event.target.value) next.mmproj = event.target.value;
                    else delete next.mmproj;
                    change({ ...value, config: next });
                  }}
                />
              </Field>
            </details>
          )}
          <CompanionFiles
            label={
              allowProjectorPath ? 'Choose downloaded projector' : undefined
            }
            model={model}
            selected={(path) =>
              change({ ...value, config: { ...config, mmproj: path } })
            }
          />
        </FieldSet>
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
            <ChoicePicker
              label="MTP head"
              value={head}
              onValueChange={(pickedValue) =>
                change({
                  ...value,
                  config: selectMtp(config, pickedValue, draftKey),
                })
              }
            >
              <PickerOption value="">None</PickerOption>
              {embedded && (
                <PickerOption value="embedded">Embedded</PickerOption>
              )}
              {head === 'embedded' && !embedded && (
                <PickerOption value="embedded" disabled>
                  Configured embedded head (metadata unavailable)
                </PickerOption>
              )}
              {head === 'configured' && (
                <PickerOption value="configured" disabled>
                  Configured speculative decoding
                </PickerOption>
              )}
              {path && !heads.some((h) => h.path === path) && (
                <PickerOption value={path}>
                  Configured head (not in matching inventory)
                </PickerOption>
              )}
              {(schema['spec-draft-model'] || schema['model-draft']) &&
                heads.map((h) => (
                  <PickerOption key={h.path} value={h.path}>
                    {h.name}
                  </PickerOption>
                ))}
            </ChoicePicker>
          </Field>
          <CompanionFiles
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
