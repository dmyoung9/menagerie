import {
  Check,
  ClockFading,
  FileText,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react';
import { SegmentedPill, type Segment } from '@/components/label-patterns';
import { activityOutcomes } from '@/lib/activity';

export type ActivityOutcomeFilter = keyof typeof activityOutcomes;

const groups = [
  {
    label: 'Progress and completion',
    options: [
      {
        id: 'active',
        label: activityOutcomes.active,
        Icon: ClockFading,
        statusTone: 'active',
      },
      {
        id: 'success',
        label: activityOutcomes.success,
        Icon: Check,
        statusTone: 'success',
      },
      { id: 'recorded', label: activityOutcomes.recorded, Icon: FileText },
    ],
  },
  {
    label: 'Problems and cancellations',
    options: [
      {
        id: 'failed',
        label: activityOutcomes.failed,
        Icon: OctagonAlert,
        statusTone: 'failed',
      },
      {
        id: 'cancelled',
        label: activityOutcomes.cancelled,
        Icon: TriangleAlert,
        statusTone: 'cancelled',
      },
    ],
  },
] satisfies { label: string; options: Segment<ActivityOutcomeFilter>[] }[];

export function ActivityOutcomeFilters({
  value,
  onChange,
}: {
  value: readonly ActivityOutcomeFilter[];
  onChange: (value: ActivityOutcomeFilter[]) => void;
}) {
  return (
    <div role="group" aria-label="Outcome" className="min-w-0 space-y-1">
      <p className="mb-0 text-xs text-muted-foreground">Outcome</p>
      <div className="pattern-pill-groups">
        {groups.map(({ label, options }) => {
          const ids = new Set<ActivityOutcomeFilter>(
            options.map(({ id }) => id),
          );
          return (
            <div key={label}>
              <SegmentedPill
                mode="multiple"
                label={label}
                options={options}
                value={value.filter((id) => ids.has(id))}
                onChange={(next) =>
                  onChange([...value.filter((id) => !ids.has(id)), ...next])
                }
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
