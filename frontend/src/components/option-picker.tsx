import { useId, type ComponentProps } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { Check, ChevronDownIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  selectItemClass,
  selectPopupClass,
  selectTriggerClass,
} from '@/components/ui/select-appearance';
import { cn } from '@/lib/utils';

type Option = readonly [
  key: string,
  label: string,
  disabled?: boolean,
  reason?: string,
];

export type OptionPickerProps = Pick<
  ComponentProps<'button'>,
  'id' | 'className' | 'disabled' | 'aria-invalid' | 'aria-describedby'
> & {
  fullWidth?: boolean;
  size?: 'sm' | 'default';
  label: string;
  value: string;
  options: readonly Option[];
  onChange: (value: string) => void;
};

const itemClass =
  'min-h-9 items-start whitespace-normal pe-8 data-disabled:opacity-70 data-highlighted:bg-foreground/10';
const popupClass =
  'max-w-[calc(100vw-1rem)] min-w-[min(12rem,calc(100vw-1rem))] overscroll-contain';
const optionLabel = (option: Option) => option[1];

function ChoiceText({
  option,
  reasonId,
}: {
  option: Option;
  reasonId: string;
}) {
  const [, label, , reason] = option;
  return (
    <span className="min-w-0 flex-1 whitespace-normal wrap-anywhere">
      {label}
      {reason && (
        <small
          id={reasonId}
          className="block text-[0.6875rem] text-muted-foreground"
        >
          {reason}
        </small>
      )}
    </span>
  );
}

export function OptionPicker({
  label,
  value,
  options,
  onChange,
  fullWidth,
  size = 'default',
  className,
  disabled,
  'aria-describedby': description,
  ...trigger
}: OptionPickerProps) {
  const id = useId();
  const selected = options.find(([key]) => key === value);
  const triggerProps = {
    ...trigger,
    'aria-label': label,
    'aria-describedby': [id, description].filter(Boolean).join(' '),
    'data-slot': 'option-picker-trigger',
    'data-value': value,
    className: cn(
      'min-w-0 max-w-full',
      fullWidth && 'w-full shrink',
      className,
    ),
  } as const;
  const unavailable = disabled || !options.some((option) => !option[2]);
  const valueText = (
    <span className="min-w-0 flex-1 truncate text-left" id={id}>
      {selected?.[1] ?? 'Choose…'}
    </span>
  );

  if (options.length > 12) {
    return (
      <Combobox.Root
        items={options}
        value={selected ?? null}
        disabled={unavailable}
        itemToStringLabel={optionLabel}
        isItemEqualToValue={(a, b) => a[0] === b[0]}
        onValueChange={(next) => {
          if (next && next[0] !== value && !next[2]) onChange(next[0]);
        }}
      >
        <Combobox.Trigger
          {...triggerProps}
          className={cn(selectTriggerClass, triggerProps.className)}
          data-size={size}
        >
          {valueText}
          <ChevronDownIcon
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
        </Combobox.Trigger>
        <Combobox.Portal>
          <Combobox.Positioner
            align="start"
            sideOffset={4}
            className="isolate z-50"
          >
            <Combobox.Popup
              aria-label={label}
              data-slot="option-picker-list"
              className={cn(
                selectPopupClass,
                popupClass,
                'flex flex-col overflow-hidden',
              )}
            >
              <div className="p-1.5">
                <Combobox.Input
                  render={<Input />}
                  aria-label={`Search ${label.toLowerCase()} choices`}
                  placeholder="Search choices…"
                />
              </div>
              <Combobox.Empty className="px-2 py-1.5 text-xs empty:hidden">
                No matching choices.
              </Combobox.Empty>
              <Combobox.List className="min-h-0 overflow-y-auto overscroll-contain p-1 empty:hidden">
                {(option: Option, index) => {
                  const reasonId = `${id}-reason-${index}`;
                  return (
                    <Combobox.Item
                      key={option[0]}
                      value={option}
                      index={index}
                      disabled={option[2]}
                      aria-label={option[1]}
                      aria-describedby={option[3] ? reasonId : undefined}
                      data-slot="option-picker-choice"
                      data-option-value={option[0]}
                      className={cn(selectItemClass, itemClass)}
                    >
                      <ChoiceText option={option} reasonId={reasonId} />
                      <Combobox.ItemIndicator className="pointer-events-none absolute end-2 top-2">
                        <Check aria-hidden="true" />
                      </Combobox.ItemIndicator>
                    </Combobox.Item>
                  );
                }}
              </Combobox.List>
            </Combobox.Popup>
          </Combobox.Positioner>
        </Combobox.Portal>
      </Combobox.Root>
    );
  }

  return (
    <Select<string>
      value={selected?.[0] ?? null}
      modal={false}
      disabled={unavailable}
      onValueChange={(next) => {
        if (next !== null && next !== value) onChange(next);
      }}
    >
      <SelectTrigger {...triggerProps} size={size}>
        <SelectValue className="min-w-0">{valueText}</SelectValue>
      </SelectTrigger>
      <SelectContent
        data-slot="option-picker-list"
        align="start"
        alignItemWithTrigger={false}
        className={popupClass}
      >
        <SelectGroup>
          {options.map((option, index) => {
            const [key, text, unavailable, reason] = option;
            const reasonId = `${id}-reason-${index}`;
            return (
              <SelectItem
                key={key}
                value={key}
                disabled={unavailable}
                label={text}
                aria-label={text}
                aria-describedby={reason ? reasonId : undefined}
                data-slot="option-picker-choice"
                data-option-value={key}
                className={itemClass}
              >
                <ChoiceText option={option} reasonId={reasonId} />
              </SelectItem>
            );
          })}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
