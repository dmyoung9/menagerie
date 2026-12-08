import type { ComponentProps, ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Table } from '@/components/ui/table';

const roles: Record<string, { label: string; fill: string }> = {
  'Model weights': {
    label: 'Weights',
    fill: 'bg-emerald-700',
  },
  'Projector candidate': {
    label: 'Projector',
    fill: 'bg-violet-700',
  },
  'Drafting head candidate': {
    label: 'Draft head',
    fill: 'bg-amber-700',
  },
  'Chat template': {
    label: 'Chat template',
    fill: 'bg-sky-700',
  },
  Configuration: { label: 'Configuration', fill: 'bg-indigo-700' },
  Tokenizer: { label: 'Tokenizer', fill: 'bg-rose-700' },
  Documentation: { label: 'Documentation', fill: 'bg-lime-800' },
};

export function FileTypeChip({ role }: { role: string }) {
  const item = roles[role];
  return (
    <Badge
      variant="secondary"
      className={`text-white ${item?.fill ?? 'bg-stone-700'}`}
    >
      {item?.label ?? role}
    </Badge>
  );
}

export function FileInventoryTable({
  children,
  label,
  ...props
}: ComponentProps<typeof Table> & { label: string; children: ReactNode }) {
  return (
    <Table aria-label={label} responsiveLayout="stacked" {...props}>
      {children}
    </Table>
  );
}
