import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { bytes } from '@/lib/formatters';

const colors: Record<string, string> = {
  models: 'bg-emerald-500/65',
  engines: 'bg-violet-400/75',
  cache: 'bg-sky-400/70',
  partial_downloads: 'bg-amber-400/75',
  other: 'bg-stone-500',
  free: 'bg-stone-800',
};
export type UsageRow = {
  id: string;
  label: string;
  bytes: number;
  complete?: boolean;
};
export function UsageBreakdown({
  rows,
  total,
  label,
}: {
  rows: UsageRow[];
  total: number | null;
  label: string;
}) {
  const fits =
    total != null &&
    total > 0 &&
    rows.every((row) => row.bytes >= 0) &&
    rows.reduce((sum, row) => sum + row.bytes, 0) <= total;
  return (
    <>
      {fits && (
        <div
          aria-hidden
          className="my-3 flex h-3 overflow-hidden rounded-full bg-muted"
        >
          {rows
            .filter((row) => row.bytes > 0)
            .map((row) => (
              <span
                key={row.id}
                className={colors[row.id] ?? 'bg-muted-foreground'}
                style={{ width: (100 * row.bytes) / total + '%' }}
                title={row.label + ' · ' + bytes(row.bytes)}
              />
            ))}
        </div>
      )}
      <Table aria-label={label}>
        <TableHeader className="sr-only">
          <TableRow>
            <TableHead>Category</TableHead>
            <TableHead>Size</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.id}>
              <TableCell>
                <span
                  aria-hidden
                  className={
                    'me-2 inline-block size-2.5 rounded-sm ' +
                    (colors[row.id] ?? 'bg-muted-foreground')
                  }
                />
                {row.label}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {row.complete === false ? 'At least ' : ''}
                {bytes(row.bytes)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </>
  );
}
