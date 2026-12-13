import type { ReactNode } from 'react';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

type ActivityType = keyof typeof activityTypes;

const typeIcons = {
  request: MessageSquare,
  download: Download,
  engine: Cpu,
  'local-model': Box,
  model: Box,
  deployment: Server,
  system: Activity,
} satisfies Record<ActivityType, typeof Activity>;

const resultColors = {
  active: 'bg-sky-800 text-white',
  success: 'bg-emerald-800 text-white',
  cancelled: 'bg-amber-800 text-white',
  failed: 'bg-red-800 text-white',
  recorded: '',
  stopped: '',
};

export function ActivityTypeButton({
  type,
  selected,
  filterIcon,
  onClick,
  children,
}: {
  type?: ActivityType;
  selected: boolean;
  filterIcon?: string;
  onClick?: () => void;
  children: ReactNode;
}) {
  const Icon = type ? typeIcons[type] : null;
  const tint =
    selected && type
      ? `${activityTone[type]} border-[color:color-mix(in_oklab,currentColor_35%,transparent)] bg-[var(--event-tint)] hover:bg-[var(--event-tint)] hover:text-[color:var(--event-ink)] dark:hover:bg-[var(--event-tint)]`
      : undefined;

  return (
    <Button
      type="button"
      size="sm"
      variant={tint ? 'ghost' : selected ? 'default' : 'outline'}
      className={tint}
      aria-pressed={selected}
      onClick={onClick}
    >
      {Icon && <Icon aria-hidden="true" data-filter-icon={filterIcon} />}
      {children}
    </Button>
  );
}

export function ActivityEventMark({
  type,
  warning = false,
}: {
  type: ActivityType;
  warning?: boolean;
}) {
  const Icon = warning ? TriangleAlert : typeIcons[type];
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

export function ActivityOutcomeBadge({
  outcome,
  children,
}: {
  outcome: keyof typeof resultColors;
  children: ReactNode;
}) {
  return (
    <Badge
      variant={outcome === 'stopped' ? 'secondary' : 'ghost'}
      className={outcome === 'stopped' ? undefined : resultColors[outcome]}
      data-event-status={outcome}
    >
      {children}
    </Badge>
  );
}
