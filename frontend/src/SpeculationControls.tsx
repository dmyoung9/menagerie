import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Field } from './ui';
import { NativePathInput } from '@/components/native-path-input';
import {
  companionOptions,
  hasEmbeddedMtp,
  isStandaloneGguf,
  selectSpeculation,
  speculationMode,
} from './companion-options';
import type { Artifact, JsonValue, RuntimeField } from './types';

export function SpeculationControls({
  model,
  models,
  config,
  schema,
  change,
}: {
  model?: Artifact;
  models: Artifact[];
  config: Record<string, JsonValue>;
  schema: Record<string, RuntimeField>;
  change: (value: Record<string, JsonValue>) => void;
}) {
  const path = String(
    config['spec-draft-model'] || config['model-draft'] || '',
  );
  const configured =
    typeof config['spec-type'] === 'string' ? config['spec-type'] : '';
  const mode = speculationMode(configured);
  const hasDraftOption = Boolean(
    schema['spec-draft-model'] || schema['model-draft'],
  );
  const draftKey = schema['spec-draft-model']
    ? 'spec-draft-model'
    : 'model-draft';
  const heads = companionOptions(model, models).heads;
  const builtIn = hasEmbeddedMtp(model);
  const selectable = (schema['spec-type']?.choices ?? []).filter((key) => {
    const known = speculationMode(key);
    if (known?.kind === 'mtp') return builtIn || hasDraftOption;
    if (known?.kind === 'external') return hasDraftOption;
    return Boolean(known);
  });
  const builtInSelected = mode?.kind === 'mtp' && !path && builtIn;
  const chooseFile =
    mode?.kind === 'external' ||
    mode?.kind === 'mtp' ||
    (!configured && !!path);
  const candidates =
    mode?.kind === 'mtp'
      ? heads
      : configured === 'draft-simple'
        ? models
            .filter(
              (item) =>
                item.id !== model?.id &&
                isStandaloneGguf(item) &&
                item.local_path,
            )
            .map((item) => ({ name: item.name, path: item.local_path! }))
        : [];
  function setPath(value: string) {
    const next = { ...config };
    delete next['model-draft'];
    delete next['spec-draft-model'];
    if (value.trim()) next[draftKey] = value;
    change(next);
  }
  return (
    <div className="grid gap-3">
      <Field label="Speculative decoding method">
        <NativeSelect
          value={configured}
          onChange={(event) =>
            change(selectSpeculation(config, event.target.value))
          }
        >
          <NativeSelectOption value="">Engine default</NativeSelectOption>
          {configured && !selectable.includes(configured) && (
            <NativeSelectOption value={configured}>
              {configured} (saved configuration)
            </NativeSelectOption>
          )}
          {selectable.map((key) => (
            <NativeSelectOption key={key} value={key}>
              {speculationMode(key)?.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>

      {mode?.kind === 'lookup' && (
        <p className="muted">
          No extra file. This method looks for repeated token sequences.
        </p>
      )}
      {builtInSelected && (
        <p className="muted">
          Built-in MTP head detected in the model weights. No extra file.
        </p>
      )}
      {chooseFile && hasDraftOption && (
        <>
          <Field
            label={mode?.kind === 'mtp' ? 'MTP head source' : 'Draft file'}
          >
            <NativeSelect
              value={path}
              onChange={(event) => setPath(event.target.value)}
            >
              <NativeSelectOption value="">
                {mode?.kind === 'mtp' && builtIn
                  ? 'Use built-in head'
                  : 'No file selected'}
              </NativeSelectOption>
              {path && !candidates.some((item) => item.path === path) && (
                <NativeSelectOption value={path}>
                  Custom draft file
                </NativeSelectOption>
              )}
              {candidates.map((item) => (
                <NativeSelectOption key={item.path} value={item.path}>
                  {item.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <details
            open={
              path && !candidates.some((item) => item.path === path)
                ? true
                : undefined
            }
          >
            <summary>Use a local draft file</summary>
            <NativePathInput
              label="Draft file path"
              browseLabel="Browse for draft model"
              kind="companion"
              modelId={model?.id}
              value={path}
              placeholder="/path/to/draft.gguf"
              change={setPath}
            />
          </details>
          <p className="muted">
            {!path && !builtInSelected
              ? 'This method needs a compatible draft file.'
              : path
                ? 'Match the draft to this target model. Compatibility is not verified until the engine loads it.'
                : ''}
          </p>
        </>
      )}
      {!!configured && configured !== 'none' && (
        <p className="muted">
          Applies on the next load. A configured method may not draft on every
          request.
        </p>
      )}
    </div>
  );
}
