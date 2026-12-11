import { FieldSet, FieldLegend } from '@/components/ui/field';
import { NumberControl, ExactNumber } from './NumberControl';
import { Field } from './ui';
import type { ModelCapabilities, ModelCatalog } from './types';
import { reasoningLabel } from './capabilityOptions';
import './capabilities.css';

export function OutputLimit({
  catalog,
  change,
  compact = false,
}: {
  catalog: ModelCatalog;
  change: (catalog: ModelCatalog) => void;
  compact?: boolean;
}) {
  const model = catalog.model || {};
  return (
    <Field
      label="Max output tokens"
      hint="Client catalog output limit, not an enforced engine ceiling. Clients may override request defaults; engine enforcement varies."
    >
      {compact ? (
        <ExactNumber
          label="Max output tokens"
          min={1}
          max={1048576}
          value={model.limit?.output}
          placeholder="Unspecified"
          change={(output) =>
            change({
              ...catalog,
              model: { ...model, limit: { ...model.limit, output } },
            })
          }
        />
      ) : (
        <NumberControl
          label="Max output tokens"
          min={1}
          max={1048576}
          sliderMax={32768}
          value={model.limit?.output}
          defaultValue={1024}
          change={(value) => {
            const limit = { ...model.limit };
            if (value !== undefined) limit.output = value;
            else delete limit.output;
            change({ ...catalog, model: { ...model, limit } });
          }}
        />
      )}
    </Field>
  );
}

export function Capabilities({
  catalog,
  change,
  valid,
  showOutputLimit = true,
  imageInputUnavailable,
}: {
  catalog: ModelCatalog;
  change: (catalog: ModelCatalog) => void;
  valid: (key: string, ok: boolean) => void;
  showOutputLimit?: boolean;
  imageInputUnavailable?: string;
}) {
  const model = catalog.model || {};
  const caps = {
    tools: false,
    input: ['text'],
    output: ['text'],
    ...model.capabilities,
  };
  const reasoning =
    caps.reasoning === true ||
    (typeof caps.reasoning === 'object' && !!caps.reasoning.supported);
  const update = (value: Partial<ModelCapabilities>) =>
    change({
      ...catalog,
      model: { ...model, capabilities: { ...caps, ...value } },
    });
  const modalities = [
    { id: 'text', label: 'Text' },
    { id: 'image', label: 'Images' },
    { id: 'audio', label: 'Audio' },
    { id: 'video', label: 'Video' },
  ];
  const check = (
    name: string,
    checked: boolean,
    set: (next: boolean) => void,
    disabled = false,
  ) => (
    <label key={name} className="flex items-center gap-2 py-1.5 text-sm">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={(event) => set(event.target.checked)}
      />
      {name}
    </label>
  );
  return (
    <section className="grid min-w-0 gap-4" aria-label="Modality declarations">
      {(['input', 'output'] as const).map((direction) => (
        <FieldSet key={direction}>
          <FieldLegend>
            {direction === 'input' ? 'Input modalities' : 'Output modalities'}
          </FieldLegend>
          <div className="grid grid-cols-2 gap-x-3">
            {modalities.map(({ id, label }) =>
              check(
                direction === 'input' ? label : reasoningLabel(id),
                caps[direction].includes(id),
                (enabled) => {
                  const next = enabled
                    ? [...new Set([...caps[direction], id])]
                    : caps[direction].filter((entry) => entry !== id);
                  if (!next.length) return;
                  valid(`${direction}-formats`, true);
                  update({ [direction]: next });
                },
                (direction === 'input' &&
                  id === 'image' &&
                  Boolean(imageInputUnavailable) &&
                  !caps.input.includes(id)) ||
                  (caps[direction].length === 1 &&
                    caps[direction].includes(id)),
              ),
            )}
          </div>
          {direction === 'input' && imageInputUnavailable && (
            <p className="text-xs text-muted-foreground">
              {imageInputUnavailable}
            </p>
          )}
        </FieldSet>
      ))}
      <FieldSet>
        <FieldLegend>Capabilities</FieldLegend>
        {check('Tools', caps.tools, (tools) => update({ tools }))}
        {check('Reasoning', reasoning, (supported) => {
          if (!supported) valid('reasoning-options', true);
          update({
            reasoning: {
              ...(typeof caps.reasoning === 'object' ? caps.reasoning : {}),
              supported,
            },
          });
        })}
      </FieldSet>
      {showOutputLimit && <OutputLimit catalog={catalog} change={change} />}
    </section>
  );
}
