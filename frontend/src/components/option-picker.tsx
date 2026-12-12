import { useId, useRef, useState } from 'react';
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

export type OptionPickerProps = {
  label: string;
  value: string;
  options: readonly (readonly [key: string, label: string])[];
  onChange: (value: string) => void;
};

export function OptionPicker({
  label,
  value,
  options,
  onChange,
}: OptionPickerProps) {
  const mobile = useIsMobile();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const current = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchable = options.length > 12;
  const selected = options.find(([key]) => key === value)?.[1];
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
            type="button"
            variant="outline"
            className="max-w-full justify-between"
            aria-label={label}
            aria-describedby={id}
            disabled={!options.length}
          />
        }
      >
        <span id={id} className="min-w-0 truncate">
          {selected ?? 'Choose…'}
        </span>
        <ChevronsUpDown aria-hidden="true" />
      </DrawerTrigger>
      <DrawerContent
        initialFocus={
          searchable && !mobile ? search : selected ? current : undefined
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
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-3">
          {visible.map(([key, text]) => (
            <Button
              key={key}
              ref={key === value ? current : undefined}
              type="button"
              variant={key === value ? 'secondary' : 'ghost'}
              aria-pressed={key === value}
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
