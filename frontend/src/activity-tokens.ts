import {
  Activity,
  Box,
  Cpu,
  Download,
  MessageSquare,
  Server,
} from 'lucide-react';
import type { activityTypes } from '@/lib/activity';

const modelTone =
  '[--event-tint:color-mix(in_oklab,var(--color-emerald-500)_15%,transparent)] [--event-ink:var(--color-emerald-800)] dark:[--event-ink:var(--color-emerald-300)] text-[color:var(--event-ink)]';
export const activityTone = {
  request:
    '[--event-tint:color-mix(in_oklab,var(--color-fuchsia-500)_15%,transparent)] [--event-ink:var(--color-fuchsia-800)] dark:[--event-ink:var(--color-fuchsia-300)] text-[color:var(--event-ink)]',
  download:
    '[--event-tint:color-mix(in_oklab,var(--color-sky-500)_15%,transparent)] [--event-ink:var(--color-sky-800)] dark:[--event-ink:var(--color-sky-300)] text-[color:var(--event-ink)]',
  engine:
    '[--event-tint:color-mix(in_oklab,var(--color-violet-500)_15%,transparent)] [--event-ink:var(--color-violet-800)] dark:[--event-ink:var(--color-violet-300)] text-[color:var(--event-ink)]',
  'local-model': modelTone,
  model: modelTone,
  deployment:
    '[--event-tint:color-mix(in_oklab,var(--color-indigo-500)_15%,transparent)] [--event-ink:var(--color-indigo-800)] dark:[--event-ink:var(--color-indigo-300)] text-[color:var(--event-ink)]',
  system:
    '[--event-tint:color-mix(in_oklab,var(--color-cyan-500)_15%,transparent)] [--event-ink:var(--color-cyan-800)] dark:[--event-ink:var(--color-cyan-300)] text-[color:var(--event-ink)]',
} satisfies Record<keyof typeof activityTypes, string>;

export const activityTypeIcons = {
  request: MessageSquare,
  download: Download,
  engine: Cpu,
  'local-model': Box,
  model: Box,
  deployment: Server,
  system: Activity,
} satisfies Record<keyof typeof activityTypes, typeof Activity>;
