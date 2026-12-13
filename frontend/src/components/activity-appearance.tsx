import {
  Activity,
  Box,
  Cpu,
  Download,
  MessageSquare,
  Server,
  TriangleAlert,
} from 'lucide-react';
import { activityTypes } from '@/lib/activity';
import { activityTone } from '@/activity-tokens';

type ActivityType = keyof typeof activityTypes;

export const activityTypeIcons = {
  request: MessageSquare,
  download: Download,
  engine: Cpu,
  'local-model': Box,
  model: Box,
  deployment: Server,
  system: Activity,
} satisfies Record<ActivityType, typeof Activity>;

export function ActivityEventMark({
  type,
  warning = false,
}: {
  type: ActivityType;
  warning?: boolean;
}) {
  const Icon = warning ? TriangleAlert : activityTypeIcons[type];
  return (
    <span
      title={activityTypes[type]}
      className={`relative isolate mt-2 grid size-7 place-items-center rounded-md bg-background before:absolute before:-inset-y-0.5 before:inset-x-0 before:-z-20 before:bg-background after:absolute after:inset-0 after:-z-10 after:rounded-md sm:size-8 ${warning ? 'after:bg-amber-500/15 text-amber-800 dark:text-amber-300' : `after:bg-[var(--event-tint)] ${activityTone[type]}`}`}
      data-event-icon={warning ? 'warning' : type}
    >
      <Icon className="size-4" aria-hidden="true" />
      <span className="sr-only">{activityTypes[type]}</span>
    </span>
  );
}
