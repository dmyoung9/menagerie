import { SetupField } from '@/components/setup-suggest';
import { useRef, useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { SettingsSection } from '@/components/settings-section';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from '@/components/ui/item';
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer';
import { FieldGroup, FieldLegend, FieldSet } from '@/components/ui/field';
import { useIsMobile } from '@/hooks/use-mobile';
import { RuntimeFlagField } from './RuntimeFlagField';
import { Empty } from './ui';
import type { ConfigPath } from './draft-form';
import { flagDefault, flagDefaultNote, runtimeFlags } from './runtime-flags';
import type { HostSnapshot, JsonValue, RuntimeField } from './types';

export function RuntimeFlagCard({
  name,
  title,
  keys,
  schema,
  value,
  change,
  host,
  disabled,
  before,
  after,
  formPath,
  engineSelected = true,
  curated = false,
  bare = false,
  exclude = [],
  showAdvanced = true,
  showEmpty = true,
  suggestion,
}: {
  name: string;
  title: string;
  keys: string[];
  schema: Record<string, RuntimeField>;
  value: Record<string, JsonValue>;
  change: (value: Record<string, JsonValue>) => void;
  host: HostSnapshot;
  disabled: boolean;
  before?: ReactNode;
  after?: ReactNode;
  formPath: ConfigPath;
  engineSelected?: boolean;
  curated?: boolean;
  /** Render inside a parent card's advanced section instead of as its own card. */
  bare?: boolean;
  exclude?: string[];
  showAdvanced?: boolean;
  showEmpty?: boolean;
  suggestion?: (
    key: string,
  ) => Omit<Parameters<typeof SetupField>[0], 'children'>;
}) {
  const [selected, setSelected] = useState<string[] | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const mobile = useIsMobile();
  const supported = keys.filter((key) => schema[key] && !exclude.includes(key));
  const available = supported.filter((key) => value[key] === undefined);
  const main = supported.filter(
    (key) =>
      value[key] !== undefined && (!curated || !showAdvanced || key === 'temp'),
  );
  const collapsed =
    curated && showAdvanced
      ? supported.filter((key) => key !== 'temp' && value[key] !== undefined)
      : [];
  const nothing = !supported.some((key) => value[key] !== undefined);
  const add = (
    <Button
      ref={trigger}
      type="button"
      variant="outline"
      size="sm"
      aria-label={`Add ${name} flags`}
      disabled={disabled || !available.length}
      onClick={() => setSelected([])}
    >
      <Plus data-icon="inline-start" />
      Add
    </Button>
  );
  const content = (key: string) => (
    <ItemContent className="min-w-0">
      <ItemTitle className="line-clamp-none">
        <span className="flex min-w-0 flex-col items-start gap-1">
          <span>{runtimeFlags[key].title}</span>{' '}
          <code>({runtimeFlags[key].syntax})</code>
        </span>
      </ItemTitle>
      <ItemDescription className="mb-0 line-clamp-none">
        default: {flagDefaultNote(key, schema[key])}
      </ItemDescription>
    </ItemContent>
  );
  const body = (
    <>
      <FieldSet disabled={disabled}>
        <FieldLegend className="sr-only">{title} flags</FieldLegend>
        <FieldGroup>
          {before}
          {bare && <div className="flag-actions">{add}</div>}
          {curated && schema.temp && value.temp === undefined && (
            <p className="text-muted-foreground text-sm">
              Temperature: unspecified · engine default.{' '}
              <Button
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() =>
                  change({ ...value, temp: flagDefault('temp', schema, value) })
                }
              >
                Override temperature
              </Button>
            </p>
          )}
          <ItemGroup aria-label={`${title} flag items`}>
            {main.map((key) => {
              const editor = (
                <RuntimeFlagField
                  key={key}
                  flag={key}
                  schema={schema}
                  value={value}
                  change={change}
                  host={host}
                  disabled={disabled}
                  formPath={formPath}
                />
              );
              return suggestion ? (
                <SetupField key={key} {...suggestion(key)}>
                  {editor}
                </SetupField>
              ) : (
                editor
              );
            })}
          </ItemGroup>
          {collapsed.length > 0 &&
            (showAdvanced ? (
              <details>
                <summary>Advanced sampling ({collapsed.length})</summary>
                <p className="text-muted-foreground text-sm">
                  Client requests may override sampling defaults. Changes to
                  engine startup defaults require reload.
                </p>
                <ItemGroup aria-label="Advanced sampling flag items">
                  {collapsed.map((key) => (
                    <RuntimeFlagField
                      key={key}
                      flag={key}
                      schema={schema}
                      value={value}
                      change={change}
                      host={host}
                      disabled={disabled}
                      formPath={formPath}
                    />
                  ))}
                </ItemGroup>
              </details>
            ) : (
              <ItemGroup aria-label={`${title} flag items`}>
                {collapsed.map((key) => (
                  <RuntimeFlagField
                    key={key}
                    flag={key}
                    schema={schema}
                    value={value}
                    change={change}
                    host={host}
                    disabled={disabled}
                    formPath={formPath}
                  />
                ))}
              </ItemGroup>
            ))}
          {showEmpty && nothing && (
            <Empty
              title={
                !engineSelected
                  ? 'Choose an engine'
                  : !supported.length
                    ? 'No supported options'
                    : 'Using engine defaults'
              }
            >
              {!engineSelected
                ? `Choose an engine to see its supported ${name} options.`
                : !supported.length
                  ? `This engine does not advertise supported ${name} options.`
                  : 'Add an override only when you need to tune a specific setting.'}
            </Empty>
          )}
          {after}
        </FieldGroup>
      </FieldSet>
      {selected !== null && (
        <Drawer
          open
          swipeDirection={mobile ? 'down' : 'right'}
          onOpenChange={(open) => {
            if (!open) setSelected(null);
          }}
        >
          <DrawerContent finalFocus={trigger}>
            <DrawerHeader>
              <DrawerTitle>Add {name} flags</DrawerTitle>
            </DrawerHeader>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-5">
              <ItemGroup aria-label={`Available ${name} flags`}>
                {available.map((key) => (
                  <Item
                    key={key}
                    size="default"
                    role="listitem"
                    render={<label />}
                  >
                    <ItemMedia>
                      <Checkbox
                        aria-label={
                          schema[key].label || runtimeFlags[key].title
                        }
                        checked={selected.includes(key)}
                        disabled={disabled}
                        onCheckedChange={(checked) =>
                          setSelected((previous) =>
                            checked
                              ? [...(previous || []), key]
                              : (previous || []).filter((k) => k !== key),
                          )
                        }
                      />
                    </ItemMedia>
                    {content(key)}
                  </Item>
                ))}
              </ItemGroup>
            </div>
            <DrawerFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setSelected(null)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={disabled || !selected.length}
                onClick={() => {
                  const next = { ...value };
                  for (const key of selected)
                    if (available.includes(key))
                      next[key] = flagDefault(key, schema, value);
                  change(next);
                  setSelected(null);
                }}
              >
                Add ({selected.length})
              </Button>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
      )}
    </>
  );
  if (bare) return body;
  return (
    <SettingsSection name={name} title={title} action={add}>
      {body}
    </SettingsSection>
  );
}
