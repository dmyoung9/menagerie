import { FieldSet, FieldLegend } from '@/components/ui/field';
import { AudioLines, Brain, Image, Type, Video, Wrench } from 'lucide-react';
import { NumberControl, ExactNumber } from './NumberControl';
import { Field } from './ui';
import type { ModelCapabilities, ModelCatalog } from './types';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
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
    { id: 'text', label: 'Text', icon: Type },
    { id: 'image', label: 'Images', icon: Image },
    { id: 'audio', label: 'Audio', icon: AudioLines },
    { id: 'video', label: 'Video', icon: Video },
  ];
  return (
    <section
      className="capabilities-panel"
      aria-label="Modalities and capabilities"
    >
      {(['input', 'output'] as const).map((direction) => (
        <FieldSet key={direction} className="output-capabilities">
          <FieldLegend>
            {direction === 'input' ? 'Input modalities' : 'Output modalities'}
          </FieldLegend>
          <ToggleGroup
            multiple
            variant="primary"
            className="flex-wrap"
            aria-label={
              direction === 'input' ? 'Input modalities' : 'Output modalities'
            }
            value={caps[direction]}
            onValueChange={(next) => {
              if (!next.length) return;
              valid(`${direction}-formats`, true);
              update({
                [direction]: [
                  ...new Set([
                    ...caps[direction].filter(
                      (id) => !modalities.some((m) => m.id === id),
                    ),
                    ...next,
                  ]),
                ],
              });
            }}
          >
            {modalities.map(({ id, label, icon: Icon }) => (
              <ToggleGroupItem
                key={id}
                value={id}
                disabled={
                  (direction === 'input' &&
                    id === 'image' &&
                    Boolean(imageInputUnavailable)) ||
                  (caps[direction].length === 1 && caps[direction].includes(id))
                }
              >
                <Icon />
                {direction === 'input' ? label : reasoningLabel(id)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          {direction === 'input' && imageInputUnavailable && (
            <p className="text-xs text-muted-foreground">
              {imageInputUnavailable}
            </p>
          )}
        </FieldSet>
      ))}
      <div className="capability-heading reasoning-heading">
        <h3>Capabilities</h3>
      </div>
      <ToggleGroup
        multiple
        variant="primary"
        className="flex-wrap"
        aria-label="Capabilities"
        value={[
          ...(caps.tools ? ['tools'] : []),
          ...(reasoning ? ['reasoning'] : []),
        ]}
        onValueChange={(next) => {
          if (!next.includes('reasoning')) valid('reasoning-options', true);
          update({
            tools: next.includes('tools'),
            reasoning: {
              ...(typeof caps.reasoning === 'object' ? caps.reasoning : {}),
              supported: next.includes('reasoning'),
            },
          });
        }}
      >
        <ToggleGroupItem value="tools">
          <Wrench />
          Tools
        </ToggleGroupItem>
        <ToggleGroupItem value="reasoning">
          <Brain />
          Reasoning
        </ToggleGroupItem>
      </ToggleGroup>
      {showOutputLimit && <OutputLimit catalog={catalog} change={change} />}
    </section>
  );
}
