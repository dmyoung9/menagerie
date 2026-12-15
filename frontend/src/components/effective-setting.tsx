import { SetupWhy, type SetupEvidence } from '@/components/setup-suggest';
import type { useOverrideDrawer } from '@/hooks/use-override-drawer';
import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, Pencil, Plus, RotateCcw, Search } from 'lucide-react';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from './ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from './ui/drawer';
import { Input } from './ui/input';
import { ChoicePicker, PickerOption } from './choice-picker';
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

function settingCopy(name: string, spec: RuntimeField) {
  return (
    help[name] ?? [
      spec.label ?? name,
      spec.description ?? 'Applies the next time this model loads.',
    ]
  );
}

export function ImportedSettingRow({
  name,
  fallback,
  value,
}: {
  name: string;
  fallback: string;
  value: string;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,max-content)] items-center gap-2 py-2">
      <dt className="break-words text-sm text-muted-foreground">
        {help[name]?.[0] ?? fallback}
      </dt>
      <dd className="min-w-0 break-words text-right text-sm tabular-nums">
        {value}
      </dd>
    </div>
  );
}

function EffectiveSetting({
  name,
  schema,
  config,
  set,
  observation,
  edit,
  remove,
  suggestion,
}: {
  name: string;
  schema: Record<string, RuntimeField>;
  config: Record<string, JsonValue>;
  set: (value: JsonValue | undefined) => void;
  observation?: SettingObservation;
  edit: (button: HTMLButtonElement) => void;
  remove: () => void;
  suggestion?: { item?: SetupEvidence; applied?: boolean; use?: () => void };
}) {
  const spec = schema[name];
  if (!spec) return null;
  const [title] = settingCopy(name, spec);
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
    <div
      className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,max-content)] items-center gap-2 py-2"
      data-setting={name}
      data-setup-applied={suggestion?.applied || undefined}
    >
      <dt className="min-w-0 break-words text-sm font-medium">{title}</dt>
      <dd className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
        <span className="max-w-[30vw] min-w-0 break-words text-right text-sm md:max-w-48">
          <span className="block truncate tabular-nums" title={label}>
            {label}
          </span>
          {isAuto && measured && (
            <span className="block text-xs text-muted-foreground">
              {measured.state === 'live' ? 'Auto · Live' : 'Auto · Last run'}
            </span>
          )}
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
          data-override-edit
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={`Edit ${title}`}
          title={`Edit ${title}`}
          onClick={(event) => edit(event.currentTarget)}
        >
          <Pencil aria-hidden="true" />
        </Button>
        {value !== undefined && (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`Remove ${title} override`}
            title={`Use default for ${title}`}
            onClick={remove}
          >
            <RotateCcw aria-hidden="true" />
          </Button>
        )}
      </dd>
      {suggestion?.item && (
        <dd className="col-span-2 flex justify-end">
          <SetupWhy
            item={suggestion.item}
            applied={suggestion.applied}
            use={suggestion.use}
          />
        </dd>
      )}
    </div>
  );
}

function SettingEditor({
  name,
  spec,
  title,
  description,
  value,
  observed,
  close,
  back,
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
  back?: () => void;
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
    <>
      <DrawerHeader>
        {back && (
          <Button
            type="button"
            className="self-start"
            variant="ghost"
            size="sm"
            onClick={back}
          >
            <ArrowLeft /> All settings
          </Button>
        )}
        <DrawerTitle>
          {back ? 'Set' : 'Edit'} {title}
        </DrawerTitle>
        <DrawerDescription>{description}</DrawerDescription>
        <code className="text-xs text-muted-foreground">--{name}</code>
      </DrawerHeader>
      <div className="grid min-h-0 gap-4 overflow-y-auto overscroll-contain p-5">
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
            <ChoicePicker
              label="Value"
              id={id}
              value={input}
              onValueChange={(pickedValue) => setInput(pickedValue)}
            >
              <PickerOption value="-1" disabled>
                Choose a value
              </PickerOption>
              {options.map((option, index) => (
                <PickerOption key={index} value={String(index)}>
                  {prettyValue(option)}
                </PickerOption>
              ))}
            </ChoicePicker>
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
      </div>
      <DrawerFooter>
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
      </DrawerFooter>
    </>
  );
}

export function AddOverride({
  title,
  options,
  schema,
  config,
  drawer,
}: {
  title: string;
  options: string[];
  schema: Record<string, RuntimeField>;
  config: Record<string, JsonValue>;
  drawer: ReturnType<typeof useOverrideDrawer>;
}) {
  if (!options.some((key) => schema[key])) return null;
  return (
    <Button
      ref={drawer.add}
      type="button"
      size="sm"
      variant="outline"
      aria-label={`Add ${title} override`}
      disabled={
        !options.some((key) => schema[key] && config[key] === undefined)
      }
      onClick={(event) => drawer.openPicker(event.currentTarget)}
    >
      <Plus aria-hidden="true" /> Add override
    </Button>
  );
}

function OverridePicker({
  available,
  schema,
  title,
  choose,
  close,
}: {
  available: string[];
  schema: Record<string, RuntimeField>;
  title: string;
  choose: (key: string) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState('');
  const availableRows = available
    .map((key) => {
      const [label, description] = settingCopy(key, schema[key]);
      return { key, label, description };
    })
    .filter(({ key, label, description }) =>
      [key, label, description]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
    );
  return (
    <>
      <DrawerHeader>
        <DrawerTitle>Add {title.toLowerCase()} override</DrawerTitle>
        <DrawerDescription>
          Find a setting by what it does or by its engine flag.
        </DrawerDescription>
        <div className="relative mt-2">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            aria-label="Find a setting"
            placeholder="Search settings…"
            className="pl-9"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </DrawerHeader>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-1">
        {availableRows.length > 0 ? (
          <ul className="divide-y">
            {availableRows.map(({ key, label, description }) => (
              <li key={key}>
                <Button
                  type="button"
                  className="h-auto w-full justify-between gap-3 py-3 whitespace-normal text-left"
                  variant="ghost"
                  aria-label={`Choose ${label}`}
                  onClick={() => choose(key)}
                >
                  <span className="grid min-w-0 gap-1">
                    <span className="text-sm font-medium">
                      {label}{' '}
                      <code className="text-xs text-muted-foreground">
                        --{key}
                      </code>
                    </span>
                    <span className="text-xs font-normal text-muted-foreground">
                      {description}
                    </span>
                  </span>
                  <Plus aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="p-3 text-sm text-muted-foreground" role="status">
            No matching settings.
          </p>
        )}
      </div>
      <DrawerFooter>
        <Button type="button" variant="outline" onClick={close}>
          Cancel
        </Button>
      </DrawerFooter>
    </>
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
  drawer,
  suggestion,
}: {
  title: string;
  common: string[];
  options: string[];
  schema: Record<string, RuntimeField>;
  config: Record<string, JsonValue>;
  set: (name: string, value: JsonValue | undefined) => void;
  observation?: SettingObservation;
  drawer: ReturnType<typeof useOverrideDrawer>;
  suggestion?: (key: string) => {
    item?: SetupEvidence;
    applied?: boolean;
    use?: () => void;
    edit?: () => void;
  };
}) {
  const mobile = useIsMobile();
  const group = useRef<HTMLDivElement>(null);
  const supported = [...new Set([...common, ...options])].filter(
    (key) => schema[key],
  );
  const listed = supported.filter(
    (key) =>
      common.includes(key) ||
      config[key] !== undefined ||
      suggestion?.(key).item !== undefined,
  );
  const available = supported.filter((key) => config[key] === undefined);
  const { panel, setPanel, trigger, add } = drawer;
  const key = panel?.key;
  const spec = key ? schema[key] : undefined;
  const activeTitle = key && spec ? settingCopy(key, spec) : null;
  const close = () => setPanel(null);
  useEffect(() => {
    if (panel?.key && !spec) setPanel(null);
  }, [panel?.key, spec, setPanel]);
  if (!supported.length) return null;
  return (
    <div className="grid gap-2" ref={group}>
      {listed.length ? (
        <dl className="divide-y border-y" aria-label={title}>
          {listed.map((key) => (
            <EffectiveSetting
              key={key}
              name={key}
              schema={schema}
              config={config}
              set={(value) => set(key, value)}
              suggestion={suggestion?.(key)}
              observation={key === 'ctx-size' ? observation : undefined}
              edit={(button) => drawer.edit(key, button)}
              remove={() => {
                const edit = group.current?.querySelector<HTMLButtonElement>(
                  `[data-setting="${key}"] [data-override-edit]`,
                );
                set(key, undefined);
                window.requestAnimationFrame(() => {
                  (edit?.isConnected ? edit : add.current)?.focus();
                });
              }}
            />
          ))}
        </dl>
      ) : (
        <p className="text-sm text-muted-foreground">Using engine defaults.</p>
      )}
      <Drawer
        open={panel !== null}
        swipeDirection={mobile ? 'down' : 'right'}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {panel && (
          <DrawerContent
            finalFocus={() =>
              trigger.current?.isConnected ? trigger.current : add.current
            }
          >
            {key && spec && activeTitle ? (
              <SettingEditor
                key={key}
                name={key}
                spec={spec}
                title={activeTitle[0]}
                description={activeTitle[1]}
                value={config[key]}
                observed={key === 'ctx-size' ? observation?.value : undefined}
                close={close}
                back={
                  panel.fromPicker
                    ? () => setPanel({ key: null, fromPicker: true })
                    : undefined
                }
                validate={(candidate) =>
                  flagError(key, candidate, schema, {
                    ...config,
                    [key]: candidate,
                  })
                }
                choose={(value) => {
                  set(key, value);
                  close();
                }}
              />
            ) : (
              <OverridePicker
                available={available}
                schema={schema}
                title={title}
                choose={(key) => setPanel({ key, fromPicker: true })}
                close={close}
              />
            )}
          </DrawerContent>
        )}
      </Drawer>
    </div>
  );
}
