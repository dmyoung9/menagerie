import {
  Ban,
  Check,
  ClockFading,
  OctagonAlert,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { useId, type ReactNode } from 'react';
import './badges-and-chips.css';

export const statuses = [
  ['active', 'In progress', ClockFading, 'Sky · activity underway'],
  ['success', 'Ready', Check, 'Emerald · successful or ready'],
  ['cancelled', 'Cancelled', TriangleAlert, 'Amber · stopped by choice'],
  ['failed', 'Needs attention', OctagonAlert, 'Red · failed or partial'],
  ['stopped', 'Stopped', Ban, 'Neutral · runtime stopped'],
] as const;

export function StatusBadge({ tone }: { tone: (typeof statuses)[number][0] }) {
  const [, label, Icon] = statuses.find(([id]) => id === tone)!;
  return (
    <span className="pattern-label pattern-badge" data-tone={tone}>
      <Icon aria-hidden="true" /> {label}
    </span>
  );
}

export function InfoChip({
  tone,
  children,
}: {
  tone: 'stopped' | 'vision';
  children: ReactNode;
}) {
  return (
    <span className="pattern-label pattern-chip" data-tone={tone}>
      {children}
    </span>
  );
}

export type Segment = {
  id: string;
  label: string;
  Icon?: LucideIcon;
  tone?: string;
};
type Selection =
  | {
      mode: 'multiple';
      value: readonly string[];
      onChange: (value: string[]) => void;
    }
  | { mode: 'single'; value: string; onChange: (value: string) => void };

export function SegmentedPill({
  label,
  options,
  ...selection
}: Selection & {
  label: string;
  options: readonly Segment[];
}) {
  const name = useId();
  return (
    <div
      className="pattern-pill"
      role={selection.mode === 'single' ? 'radiogroup' : 'group'}
      aria-label={label}
    >
      {options.map(({ id, label: caption, Icon, tone }) => {
        const selected =
          selection.mode === 'single'
            ? selection.value === id
            : selection.value.includes(id);
        const content = (
          <>
            {Icon && <Icon aria-hidden="true" />} {caption}
          </>
        );
        const className = ['pattern-label pattern-segment', tone]
          .filter(Boolean)
          .join(' ');
        return selection.mode === 'single' ? (
          <label key={id} className={className} data-selected={selected}>
            <input
              className="sr-only"
              type="radio"
              name={name}
              checked={selected}
              onChange={() => selection.onChange(id)}
            />
            {content}
          </label>
        ) : (
          <button
            key={id}
            type="button"
            className={className}
            aria-pressed={selected}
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
