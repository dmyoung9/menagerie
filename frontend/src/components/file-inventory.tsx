import type { ComponentProps, ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Table } from '@/components/ui/table';

const roles: Record<string, { label: string; style: string }> = {
  'Model weights': {
    label: 'Weights',
    style: 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200',
  },
  'Projector candidate': {
    label: 'Projector',
    style: 'border-violet-500/35 bg-violet-500/10 text-violet-200',
  },
  'Drafting head candidate': {
    label: 'Draft head',
    style: 'border-amber-500/35 bg-amber-500/10 text-amber-200',
  },
  'Chat template': {
    label: 'Chat template',
    style: 'border-sky-500/35 bg-sky-500/10 text-sky-200',
  },
};

export function FileTypeChip({ role }: { role: string }) {
  const item = roles[role];
  return (
    <Badge
      variant="outline"
      className={item?.style ?? 'bg-muted text-muted-foreground'}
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
    <Table aria-label={label} {...props}>
      {children}
    </Table>
  );
}
