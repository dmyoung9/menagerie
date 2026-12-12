import { useId, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { Check, ChevronsUpDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';
import { Input } from '@/components/ui/input';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';

export type OptionPickerProps = Pick<
  ComponentProps<'button'>,
  'id' | 'className' | 'disabled' | 'aria-invalid' | 'aria-describedby'
> & {
  fullWidth?: boolean;
  size?: 'sm' | 'default';
  label: string;
  value: string;
  options: readonly (readonly [
    key: string,
    label: string,
    disabled?: boolean,
    reason?: string,
  ])[];
  onChange: (value: string) => void;
};

export function OptionPicker({
  label,
  value,
  options,
  onChange,
  fullWidth,
  size,
  className,
  disabled,
  'aria-describedby': describedBy,
  ...trigger
}: OptionPickerProps) {
  const mobile = useIsMobile();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const current = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchable = options.length > 12;
  const selected = options.find(([key]) => key === value);
  const needle = query.trim().toLowerCase();
  const visible = searchable
    ? options.filter(([, text]) => text.toLowerCase().includes(needle))
    : options;

  function changeOpen(next: boolean) {
    if (next) setQuery('');
    setOpen(next);
  }

  return (
    <Drawer
      open={open}
      onOpenChange={changeOpen}
      swipeDirection={mobile ? 'down' : 'right'}
    >
      <DrawerTrigger
        render={
          <Button
            {...trigger}
            type="button"
            variant="outline"
            size={size}
            data-slot="option-picker-trigger"
            data-value={value}
            className={cn(
              'min-w-0 max-w-full justify-between',
              fullWidth && 'w-full shrink',
              className,
            )}
            aria-label={label}
            aria-describedby={[id, describedBy].filter(Boolean).join(' ')}
            disabled={
              disabled || !options.some(([, , unavailable]) => !unavailable)
            }
          />
        }
      >
        <span id={id} className="min-w-0 truncate">
          {selected?.[1] ?? 'Choose…'}
        </span>
        <ChevronsUpDown aria-hidden="true" />
      </DrawerTrigger>
      <DrawerContent
        initialFocus={
          searchable && !mobile
            ? search
            : selected && !selected[2]
              ? current
              : undefined
        }
      >
        <DrawerHeader>
          <DrawerTitle>{label}</DrawerTitle>
          {searchable && (
            <Input
              ref={search}
              type="search"
              aria-label={`Search ${label.toLowerCase()} choices`}
              placeholder="Search choices…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          )}
        </DrawerHeader>
        <div
          className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-3"
          onKeyDown={(event) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key))
              return;
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                'button:not(:disabled)',
              ),
            );
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            if (index < 0) return;
            const target =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : Math.min(
                      buttons.length - 1,
                      Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)),
                    );
            event.preventDefault();
            buttons[target]?.focus();
          }}
        >
          {visible.map(([key, text, unavailable, reason], index) => (
            <Button
              key={key}
              ref={key === value ? current : undefined}
              type="button"
              variant={key === value ? 'secondary' : 'ghost'}
              aria-pressed={key === value}
              aria-label={text}
              aria-describedby={reason ? `${id}-reason-${index}` : undefined}
              disabled={unavailable}
              data-slot="option-picker-choice"
              data-option-value={key}
              className="h-auto min-h-11 w-full justify-between gap-3 whitespace-normal px-3 py-2 text-start"
              onClick={() => {
                if (key !== value) onChange(key);
                changeOpen(false);
              }}
            >
              <span
                className={cn(
                  'min-w-0 wrap-anywhere',
                  key === value && 'font-semibold',
                )}
              >
                {text}
                {reason && (
                  <small
                    id={`${id}-reason-${index}`}
                    className="block font-normal text-muted-foreground"
                  >
                    {reason}
                  </small>
                )}
              </span>
              {key === value && <Check aria-hidden="true" />}
            </Button>
          ))}
          {!visible.length && (
            <p role="status" className="px-3 py-2 text-muted-foreground">
              No matching choices.
            </p>
          )}
        </div>
        <DrawerFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => changeOpen(false)}
          >
            Cancel
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
