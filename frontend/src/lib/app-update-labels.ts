import type { AppUpdateState } from '../types';

export const updateStatusLabel: Record<AppUpdateState, string> = {
  not_checked: 'Not checked',
  update_available: 'Update available',
  up_to_date: 'Up to date',
  unsupported: 'No compatible release',
  check_failed: 'Check failed',
};
