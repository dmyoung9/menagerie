import type { ComponentProps, ReactNode } from 'react';
import { InfoChip } from '@/components/label-patterns';
import { Table } from '@/components/ui/table';
import './file-inventory.css';

const roles: Record<string, { label: string; palette: string }> = {
  'Model weights': {
    label: 'Weights',
    palette: 'weights',
  },
  'Projector candidate': {
    label: 'Projector',
    palette: 'projector',
  },
  'Drafting head candidate': {
    label: 'Draft head',
    palette: 'draft',
  },
  'Draft model': { label: 'Draft model', palette: 'draft' },
  'Chat template': {
    label: 'Chat template',
    palette: 'template',
  },
  Configuration: { label: 'Configuration', palette: 'config' },
  Tokenizer: { label: 'Tokenizer', palette: 'tokenizer' },
  Documentation: { label: 'Documentation', palette: 'docs' },
};

export function FileTypeChip({ role }: { role: string }) {
  const item = roles[role];
  return (
    <InfoChip data-file-role={item?.palette ?? 'other'}>
      {item?.label ?? role}
    </InfoChip>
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
