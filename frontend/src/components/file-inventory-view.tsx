import type { ComponentProps, ReactNode } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  OptionPicker,
  type OptionPickerProps,
} from '@/components/option-picker';
import { Input } from '@/components/ui/input';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import {
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { FileInventoryTable, FileTypeChip } from './file-inventory';

type Column<K> = readonly [key: K, label: string];

export function InventoryFilters({
  search,
  searchLabel,
  setSearch,
  onClear,
  active,
  children,
}: {
  search: string;
  searchLabel: string;
  setSearch: (s: string) => void;
  onClear: () => void;
  active: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid min-w-36 flex-1 gap-1 text-xs">
        Filename
        <Input
          type="search"
          aria-label={searchLabel}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter files…"
        />
      </label>
      {children}
      <Button variant="outline" disabled={!active} onClick={onClear}>
        Clear filters
      </Button>
    </div>
  );
}

export function InventoryFilter({
  customPicker,
  ...props
}: OptionPickerProps & { customPicker?: boolean }) {
  const { label, value, options, onChange } = props;
  if (customPicker)
    return (
      <div className="grid min-w-0 gap-1 text-xs">
        <span aria-hidden="true">{label}</span>
        <OptionPicker {...props} />
      </div>
    );

  return (
    <label className="grid gap-1 text-xs">
      {label}
      <ChoicePicker
        aria-label={label}
        value={value}
        onValueChange={(pickedValue) => onChange(pickedValue)}
      >
        {options.map(([key, text]) => (
          <PickerOption key={key} value={key}>
            {text}
          </PickerOption>
        ))}
      </ChoicePicker>
    </label>
  );
}

export function InventorySelectionBar({
  summary,
  onClear,
  children,
  sticky = 'top',
  clearDisabled,
}: {
  summary: ReactNode;
  sticky?: 'top' | 'bottom' | false;
  clearDisabled?: boolean;
  onClear: () => void;
  children: ReactNode;
}) {
  return (
    <div
      aria-label="Selected file actions"
      role="group"
      className={
        'flex flex-wrap items-center gap-2 rounded-md border bg-card p-2 ' +
        (sticky === 'top'
          ? 'sticky top-2 z-10 shadow-sm'
          : sticky === 'bottom'
            ? 'sticky bottom-2 z-10 shadow-sm'
            : '')
      }
    >
      <span className="flex-1 basis-40 text-xs" role="status">
        {summary}
      </span>
      <Button
        variant={sticky === 'top' ? 'ghost' : 'outline'}
        size="sm"
        onClick={onClear}
        disabled={clearDisabled}
      >
        Clear selection
      </Button>
      {children}
    </div>
  );
}

export function FileEntriesTable<K extends string>({
  label,
  columns,
  sort,
  onSort,
  selection,
  children,
  containerProps,
  customPicker,
}: {
  label: string;
  customPicker?: boolean;
  containerProps?: ComponentProps<typeof FileInventoryTable>['containerProps'];
  columns: ReadonlyArray<Column<K>>;
  sort: { key: K; desc: boolean };
  onSort: (k: K, desc?: boolean) => void;
  selection: {
    checked: boolean;
    partial: boolean;
    disabled: boolean;
    onChange: (checked: boolean) => void;
  };
  children: ReactNode;
}) {
  const sortValue = sort.key + (sort.desc ? ':desc' : ':asc');
  const sortOptions = columns.flatMap(([key, title]) =>
    [false, true].map(
      (desc) =>
        [
          key + (desc ? ':desc' : ':asc'),
          `${title} ${desc ? '↓' : '↑'}`,
        ] as const,
    ),
  );
  const changeSort = (value: string) => {
    const [key, direction] = value.split(':');
    const column = columns.find(([id]) => id === key);
    if (column) onSort(column[0], direction === 'desc');
  };
  return (
    <FileInventoryTable label={label} containerProps={containerProps}>
      <TableHeader role="rowgroup">
        <TableRow role="row">
          <TableHead
            role="columnheader"
            data-table-stack="select"
            className="w-10 min-w-10 px-0 text-center"
          >
            <div className="flex justify-center">
              <Checkbox
                aria-label="Select all visible files"
                checked={selection.checked}
                indeterminate={selection.partial}
                disabled={selection.disabled}
                onCheckedChange={selection.onChange}
              />
            </div>
          </TableHead>
          {columns.map(([key, title]) => (
            <TableHead
              key={key}
              role="columnheader"
              data-table-stack={key === 'file' ? 'primary' : 'desktop-only'}
              aria-sort={
                sort.key === key
                  ? sort.desc
                    ? 'descending'
                    : 'ascending'
                  : undefined
              }
              className={key === 'size' ? 'text-right' : undefined}
            >
              <Button
                variant="ghost"
                size="sm"
                className="-ms-2"
                aria-label={'Sort by ' + title}
                onClick={() => onSort(key)}
              >
                {title}
                {sort.key === key &&
                  (sort.desc ? (
                    <ArrowDown aria-hidden="true" />
                  ) : (
                    <ArrowUp aria-hidden="true" />
                  ))}
              </Button>
            </TableHead>
          ))}
          <TableHead
            role="columnheader"
            data-table-stack="compact-caption"
            aria-hidden="true"
          >
            Select all
          </TableHead>
          <TableHead role="columnheader" data-table-stack="compact-sort">
            {customPicker ? (
              <OptionPicker
                label="Sort files"
                value={sortValue}
                options={sortOptions}
                onChange={changeSort}
              />
            ) : (
              <ChoicePicker
                aria-label="Sort files"
                value={sortValue}
                onValueChange={(pickedValue) => changeSort(pickedValue)}
              >
                {sortOptions.map(([value, text]) => (
                  <PickerOption key={value} value={value}>
                    {text}
                  </PickerOption>
                ))}
              </ChoicePicker>
            )}
          </TableHead>
          <TableHead
            role="columnheader"
            data-table-stack="desktop-only"
            className="w-12"
          >
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody role="rowgroup">{children}</TableBody>
    </FileInventoryTable>
  );
}

/** The repository inventory, without selection or per-file actions. */
export function RequiredFileEntriesTable({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <FileInventoryTable
      label={label}
      containerProps={{ className: 'required-file-inventory' }}
    >
      <TableHeader role="rowgroup">
        <TableRow role="row">
          {['File', 'Type', 'Quant', 'Size', 'Availability'].map((title) => (
            <TableHead
              key={title}
              role="columnheader"
              data-table-stack="desktop-only"
              className={title === 'Size' ? 'text-right' : undefined}
            >
              {title}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody role="rowgroup">{children}</TableBody>
    </FileInventoryTable>
  );
}

export function FileEntryRow({
  selection,
  name,
  role,
  quant,
  size,
  quantUnavailable,
  downloaded,
  actions,
  secondary = false,
  suggested = false,
  readOnly = false,
}: {
  selection?: {
    label: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
  };
  name: ReactNode;
  role: string;
  quant: ReactNode;
  quantUnavailable?: boolean;
  size: ReactNode;
  downloaded?: ReactNode;
  actions?: ReactNode;
  secondary?: boolean;
  suggested?: boolean;
  readOnly?: boolean;
}) {
  return (
    <TableRow
      role="row"
      data-state={selection?.checked ? 'selected' : undefined}
      data-setup-applied={suggested || undefined}
      className={
        suggested
          ? 'setup-suggested-row'
          : secondary
            ? 'bg-muted/20 text-muted-foreground'
            : undefined
      }
    >
      {!readOnly && (
        <TableCell
          role="cell"
          data-table-stack="select"
          className="px-0 text-center"
        >
          <div className="flex justify-center">
            {selection && (
              <Checkbox
                aria-label={selection.label}
                checked={selection.checked}
                disabled={selection.disabled}
                onCheckedChange={selection.onChange}
              />
            )}
          </div>
        </TableCell>
      )}
      <TableCell
        role="cell"
        data-table-stack="primary"
        className="relative whitespace-normal break-words"
      >
        {name}
      </TableCell>
      <TableCell role="cell" data-table-stack="meta-start">
        <FileTypeChip role={role} />
      </TableCell>
      <TableCell
        role="cell"
        data-table-stack="meta-middle"
        data-stack-empty={
          quantUnavailable || quant === '—' || quant == null ? '' : undefined
        }
      >
        {quant}
      </TableCell>
      <TableCell
        role="cell"
        data-table-stack="meta-end"
        className="text-right tabular-nums"
      >
        {size}
      </TableCell>
      {downloaded !== undefined && (
        <TableCell
          role="cell"
          data-table-stack="status"
          data-stack-with-action={actions ? '' : undefined}
        >
          {downloaded}
        </TableCell>
      )}
      {!readOnly && (
        <TableCell
          role="cell"
          data-table-stack="action"
          data-stack-with-status={downloaded ? '' : undefined}
          className="px-0"
        >
          <div className="flex justify-center">{actions}</div>
        </TableCell>
      )}
    </TableRow>
  );
}
