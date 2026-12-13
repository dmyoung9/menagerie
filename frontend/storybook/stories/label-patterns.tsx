import {
  Ban,
  Check,
  ClockFading,
  OctagonAlert,
  TriangleAlert,
} from 'lucide-react';

export const statuses = [
  ['active', 'In progress', ClockFading, 'Sky · activity underway'],
  ['success', 'Ready', Check, 'Emerald · successful or ready'],
  ['cancelled', 'Cancelled', TriangleAlert, 'Amber · stopped by choice'],
  ['failed', 'Needs attention', OctagonAlert, 'Red · failed or partial'],
  ['stopped', 'Stopped', Ban, 'Neutral · runtime stopped'],
] as const;
