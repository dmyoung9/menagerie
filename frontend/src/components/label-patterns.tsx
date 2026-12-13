import {
  Ban,
  Check,
  ClockFading,
  OctagonAlert,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useId, type ComponentProps, type ReactNode } from 'react';
import './label-patterns.css';

const statuses = [
  ['active', 'In progress', ClockFading],
  ['success', 'Ready', Check],
  ['cancelled', 'Cancelled', TriangleAlert],
  ['failed', 'Needs attention', OctagonAlert],
  ['stopped', 'Stopped', Ban],
] as const;

export type StatusTone = (typeof statuses)[number][0] | 'neutral' | 'warning';

export function StatusBadge({
  tone,
  children,
  eventStatus,
}: {
  tone: StatusTone;
  children?: ReactNode;
  eventStatus?: string;
}) {
  const status = statuses.find(([id]) => id === tone);
  const Icon = tone === 'warning' ? TriangleAlert : status?.[2];
  return (
    <span
      className="pattern-label pattern-badge"
      data-tone={tone}
      data-event-status={eventStatus}
      data-slot="badge"
    >
      {Icon && <Icon aria-hidden="true" />}
      {children ?? status?.[1]}
    </span>
  );
}

export function InfoChip({
  tone = 'neutral',
  children,
  className,
  ...props
}: ComponentProps<'span'> & {
  tone?: 'neutral' | 'vision' | 'audio' | 'text';
}) {
  return (
    <span
      {...props}
      className={['pattern-label pattern-chip', className]
        .filter(Boolean)
        .join(' ')}
      data-tone={tone}
    >
      {children}
    </span>
  );
}

export type Segment<Value extends string = string> = {
  id: Value;
  label: string;
  Icon?: LucideIcon;
  tone?: string;
  statusTone?: StatusTone;
};
type Selection<Value extends string> =
  | {
      mode: 'multiple';
      value: readonly Value[];
      onChange: (value: Value[]) => void;
    }
  | { mode: 'single'; value: Value; onChange: (value: Value) => void };

export function SegmentedPill<Value extends string>({
  label,
  options,
  disabled,
  ...selection
}: Selection<Value> & {
  label: string;
  options: readonly Segment<Value>[];
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <div
      className="pattern-pill"
      role={selection.mode === 'single' ? 'radiogroup' : 'group'}
      aria-label={label}
    >
      {options.map(({ id, label: caption, Icon, tone, statusTone }) => {
        const selected =
          selection.mode === 'single'
            ? selection.value === id
            : selection.value.includes(id);
        const content = (
          <>
            {Icon && <Icon aria-hidden="true" data-filter-icon={id} />}{' '}
            {caption}
          </>
        );
        const className = ['pattern-label pattern-segment', tone]
          .filter(Boolean)
          .join(' ');
        return selection.mode === 'single' ? (
          <label
            key={id}
            className={className}
            data-tone={statusTone}
            data-selected={selected}
          >
            <input
              className="absolute inset-0 m-0 size-full cursor-inherit opacity-0"
              type="radio"
              name={name}
              value={id}
              checked={selected}
              disabled={disabled}
              onChange={() => selection.onChange(id)}
            />
            {content}
          </label>
        ) : (
          <button
            key={id}
            type="button"
            className={className}
            data-tone={statusTone}
            aria-pressed={selected}
            disabled={disabled}
            data-selected={selected}
            onClick={() =>
              selection.onChange(
                selected
                  ? selection.value.filter((value) => value !== id)
                  : [...selection.value, id],
              )
            }
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}
