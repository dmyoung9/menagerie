import { useId, useRef, useState } from 'react';
import { Button } from './ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/dialog';
import { Input } from './ui/input';
import { NativeSelect, NativeSelectOption } from './ui/native-select';
import { Slider } from './ui/slider';
import { Switch } from './ui/switch';
import { flagError } from '@/flag-validation';
import type { JsonValue, RuntimeField } from '@/types';

const help: Record<string, [string, string]> = {
  'ctx-size': [
    'Context capacity',
    'How much text the engine can keep in memory. A longer context usually uses more memory.',
  ],
  'max-model-len': [
    'Context capacity',
    'How much text the engine can keep in memory. A longer context usually uses more memory.',
  ],
  temp: [
    'Temperature',
    'Lower values make replies more predictable. Raise it for more variety.',
  ],
  'top-p': [
    'Top-p',
    'Limits the choices to the most likely next tokens. Lower it to reduce unusual choices.',
  ],
  'top-k': [
    'Top-k',
    'Limits how many possible next tokens the model considers.',
  ],
  'min-p': [
    'Min-p',
    'Filters out unlikely next tokens relative to the most likely one.',
  ],
  'presence-penalty': [
    'Presence penalty',
    'Higher values discourage returning to words or ideas the model has already used.',
  ],
  'repeat-penalty': [
    'Repetition penalty',
    'Increase it if replies get stuck repeating the same text.',
  ],
  'reasoning-budget': [
    'Reasoning budget',
    'Limits how many tokens the model can spend thinking before answering.',
  ],
  'flash-attn': [
    'Flash attention',
    'Can reduce memory use while reading longer prompts. Some cache formats require it.',
  ],
  'cache-type-k': [
    'Key cache format',
    'A smaller format can save memory, with a possible quality tradeoff.',
  ],
  'cache-type-v': [
    'Value cache format',
    'A smaller format can save memory. Quantized values require flash attention.',
  ],
  parallel: [
    'Parallel requests',
    'More slots allow more requests at once and may leave less context for each.',
  ],
  fit: [
    'Automatic memory fit',
    'Lets the engine choose placement to fit available device memory.',
  ],
  'batch-size': [
    'Prompt batch size',
    'Larger batches can process prompts faster but need more memory.',
  ],
  'ubatch-size': [
    'Physical batch size',
    'Limits how much of a prompt batch is processed at once.',
  ],
  threads: [
    'Generation threads',
    'How many CPU threads to use while generating.',
  ],
  'threads-batch': [
    'Prompt threads',
    'How many CPU threads to use while processing prompts.',
  ],
};

const ranges: Record<string, [number, number, number]> = {
  temp: [0, 2, 0.01],
  'top-p': [0, 1, 0.01],
  'top-k': [0, 200, 1],
  'min-p': [0, 1, 0.01],
  'repeat-penalty': [0, 2, 0.01],
  'presence-penalty': [-2, 2, 0.01],
  parallel: [1, 16, 1],
};
const choicesFor = (field: RuntimeField) =>
  (field.choices ?? field.enum ?? field.options ?? []).filter(
    (v): v is number | boolean | string =>
      ['string', 'boolean', 'number'].includes(typeof v),
  );

function prettyValue(value: unknown) {
  return typeof value === 'number'
    ? value.toLocaleString()
    : typeof value === 'boolean'
      ? value
        ? 'On'
        : 'Off'
      : typeof value === 'string'
        ? value
        : 'Default';
}

export type SettingObservation = {
  value: number;
  state: 'live' | 'last';
  pin: boolean;
};

export function EffectiveSetting({
  name,
  schema,
  config,
  set,
  observation,
  startOpen = false,
}: {
  name: string;
  schema: Record<string, RuntimeField>;
  config: Record<string, JsonValue>;
  set: (value: JsonValue | undefined) => void;
  observation?: SettingObservation;
  startOpen?: boolean;
}) {
  const [open, setOpen] = useState(startOpen);
  const trigger = useRef<HTMLButtonElement>(null);
  const spec = schema[name];
  if (!spec) return null;
  const [title, description] = help[name] ?? [
    spec.label ?? name,
    spec.description ?? 'Applies the next time this model loads.',
  ];
  const value = config[name];
  const auto = spec.presentation?.automatic_value;
  const isAuto = value === undefined || (auto != null && value === auto);
  const measured =
    observation && (isAuto || observation.value !== value)
      ? observation
      : undefined;
  const label = isAuto
    ? measured
      ? prettyValue(measured.value)
      : auto != null
        ? 'Auto'
        : 'Default'
    : prettyValue(value);
  return (
    <div className="flex min-w-0 items-center gap-3 py-2" data-setting={name}>
      <dt className="min-w-0 flex-1 text-sm font-medium">{title}</dt>
      <dd className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <span className="text-right text-sm">
          <span className="block tabular-nums">{label}</span>
          <span className="block text-xs text-muted-foreground">
            {isAuto && measured
              ? measured.state === 'live'
                ? 'Auto · Live'
                : 'Auto · Last run'
              : !isAuto
                ? 'Override'
                : ''}
          </span>
          {!isAuto && measured && (
            <span className="block text-xs text-muted-foreground">
              {prettyValue(measured.value)}{' '}
              {measured.state === 'live' ? 'live' : 'last run'}
            </span>
          )}
        </span>
        {isAuto && measured?.pin && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            aria-label={`Pin ${title}`}
            onClick={() => set(measured.value)}
          >
            Pin
          </Button>
        )}
        <Button
          ref={trigger}
          type="button"
          size="sm"
          variant="ghost"
          aria-label={`Edit ${title}`}
          onClick={() => setOpen(true)}
        >
          Edit
        </Button>
      </dd>
      {open && (
        <SettingDialog
          name={name}
          spec={spec}
          title={title}
          description={description}
          value={value}
          observed={isAuto ? observation?.value : undefined}
          close={() => setOpen(false)}
          finalFocus={trigger}
          validate={(next) =>
            flagError(name, next, schema, { ...config, [name]: next })
          }
          choose={(next) => {
            set(next);
            setOpen(false);
          }}
        />
      )}
    </div>
  );
}

function SettingDialog({
  name,
  spec,
  title,
  description,
  value,
  observed,
  close,
  finalFocus,
  validate,
  choose,
}: {
  name: string;
  spec: RuntimeField;
  title: string;
  description: string;
  value?: JsonValue;
  observed?: number;
  close: () => void;
  finalFocus: React.RefObject<HTMLButtonElement | null>;
  validate: (value: JsonValue) => string | undefined;
  choose: (value: JsonValue | undefined) => void;
}) {
  const id = useId();
  const options = choicesFor(spec);
  const isSwitch =
    !options.length && (spec.type === 'boolean' || spec.type === 'bool');
  const isNumber =
    !options.length &&
    !isSwitch &&
    ('integer number'.split(' ').includes(spec.type ?? '') ||
      typeof value === 'number' ||
      !!ranges[name]);
  const preset =
    name === 'ctx-size' || name === 'max-model-len'
      ? [8192, 16384, 32768, 65536, 131072, 262144]
      : ['batch-size', 'ubatch-size', 'reasoning-budget'].includes(name)
        ? [512, 1024, 2048, 4096, 8192]
        : [];
  const initial = value ?? observed ?? spec.engine_default ?? spec.default;
  const [input, setInput] = useState(
    options.length
      ? String(options.indexOf(initial as never))
      : isSwitch
        ? String(initial === true)
        : typeof initial === 'string' || typeof initial === 'number'
          ? String(initial)
          : '',
  );
  const next = options.length
    ? options[Number(input)]
    : isSwitch
      ? input === 'true'
      : isNumber
        ? Number(input)
        : input;
  const range = ranges[name];
  const min = Math.max(spec.min ?? -Infinity, range?.[0] ?? 0);
  const max = Math.min(spec.max ?? Infinity, range?.[1] ?? 0);
  const error =
    next === undefined
      ? 'Choose a value.'
      : isNumber && !input.trim()
        ? 'Enter a value.'
        : isNumber && !Number.isFinite(next)
          ? 'Enter a finite number.'
          : validate(next);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent finalFocus={finalFocus} className="sm:max-w-md">
        <DialogHeaderText title={title} description={description} name={name} />
        {preset.length > 0 && (
          <div
            className="flex flex-wrap gap-1"
            role="group"
            aria-label="Presets"
          >
            {preset
              .filter(
                (n) =>
                  n >= (spec.min ?? -Infinity) && n <= (spec.max ?? Infinity),
              )
              .map((n) => (
                <Button
                  key={n}
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-pressed={Number(input) === n}
                  onClick={() => setInput(String(n))}
                >
                  {n >= 8192 ? `${n / 1024}K` : prettyValue(n)}
                </Button>
              ))}
            {typeof spec.presentation?.automatic_value === 'number' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  setInput(String(spec.presentation?.automatic_value))
                }
              >
                Auto
              </Button>
            )}
          </div>
        )}
        <div className="grid gap-3">
          {range && !options.length && max > min && (
            <Slider
              aria-label={`${title} range`}
              min={min}
              max={max}
              step={range[2]}
              value={[Math.min(max, Math.max(min, Number(input) || 0))]}
              onValueChange={(next) =>
                setInput(String(Array.isArray(next) ? next[0] : next))
              }
            />
          )}
          <label htmlFor={id} className="text-sm font-medium">
            Value
          </label>
          {options.length ? (
            <NativeSelect
              id={id}
              value={input}
              onChange={(event) => setInput(event.target.value)}
            >
              <NativeSelectOption value="-1" disabled>
                Choose a value
              </NativeSelectOption>
              {options.map((option, index) => (
                <NativeSelectOption key={index} value={String(index)}>
                  {prettyValue(option)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          ) : isSwitch ? (
            <Switch
              id={id}
              checked={input === 'true'}
              onCheckedChange={(checked) => setInput(String(checked))}
            />
          ) : (
            <Input
              id={id}
              type={isNumber ? 'number' : 'text'}
              inputMode={isNumber ? 'decimal' : 'text'}
              step={spec.type === 'integer' ? 1 : 'any'}
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (!error) choose(next);
                }
              }}
            />
          )}
          {error && input && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => choose(undefined)}
            disabled={value === undefined}
          >
            Use default
          </Button>
          <Button type="button" variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button type="button" disabled={!!error} onClick={() => choose(next)}>
            Set override
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DialogHeaderText({
  title,
  description,
  name,
}: {
  title: string;
  description: string;
  name: string;
}) {
  return (
    <div className="grid gap-2">
      <DialogTitle>Edit {title}</DialogTitle>
      <DialogDescription>{description}</DialogDescription>
      <code className="text-xs text-muted-foreground">--{name}</code>
    </div>
  );
}

export function EffectiveSettingGroup({
  title,
  common,
  options,
  schema,
  config,
  set,
  observation,
}: {
  title: string;
  common: string[];
  options: string[];
  schema: Record<string, RuntimeField>;
  config: Record<string, JsonValue>;
  set: (name: string, value: JsonValue | undefined) => void;
  observation?: SettingObservation;
}) {
  const [adding, setAdding] = useState(false);
  const [active, setActive] = useState<string>();
  const supported = [...new Set([...common, ...options])].filter(
    (key) => schema[key],
  );
  const listed = supported.filter(
    (key) =>
      common.includes(key) || config[key] !== undefined || key === active,
  );
  const available = supported.filter((key) => !listed.includes(key));
  if (!supported.length) return null;
  return (
    <div className="grid gap-2">
      <dl className="divide-y border-y" aria-label={title}>
        {listed.map((key) => (
          <EffectiveSetting
            key={key}
            name={key}
            schema={schema}
            config={config}
            set={(value) => {
              set(key, value);
              if (value === undefined && key === active) setActive(undefined);
            }}
            observation={key === 'ctx-size' ? observation : undefined}
            startOpen={key === active}
          />
        ))}
      </dl>
      {available.length > 0 && (
        <Button
          type="button"
          className="justify-self-start"
          size="sm"
          variant="outline"
          aria-label={`Add ${title} override`}
          onClick={() => setAdding(true)}
        >
          Add override
        </Button>
      )}
      {adding && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setAdding(false);
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogTitle>Add {title.toLowerCase()} override</DialogTitle>
            <DialogDescription>
              Only adjust settings you want to change.
            </DialogDescription>
            <div className="grid max-h-[50vh] gap-1 overflow-auto">
              {available.map((key) => (
                <Button
                  type="button"
                  className="h-auto justify-start whitespace-normal text-left"
                  variant="ghost"
                  key={key}
                  onClick={() => {
                    setAdding(false);
                    setActive(key);
                  }}
                >
                  <span>
                    {help[key]?.[0] ?? schema[key].label ?? key}{' '}
                    <code className="text-muted-foreground">--{key}</code>
                  </span>
                </Button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
