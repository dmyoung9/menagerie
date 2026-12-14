import { FileEntryRow, RequiredFileEntriesTable } from './file-inventory-view';
import { RepositoryFitBadge } from './repository-fit-badge';
import { bytes } from '@/lib/formatters';
import { detectQuant } from '@/repository-model';
import { quantization } from '@/variants';
import {
  repositoryWeightFit,
  type RepositoryWeightFitOptions,
} from '@/variant-fit';
import type { HostSnapshot } from '@/types';

type RequiredFile = {
  name: string;
  role: string;
  size: number | null;
  installed: boolean;
  available_locally: boolean;
};

export function SharedImportFiles({
  files,
  host,
  fitOptions,
}: {
  files: RequiredFile[];
  host?: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
}) {
  const weights = files.filter((file) => file.role === 'weights');
  const modelAndDraft = files.filter((file) => file.role !== 'projector');
  const total = modelAndDraft.every((file) => file.size != null)
    ? modelAndDraft.reduce((sum, file) => sum + (file.size ?? 0), 0)
    : null;
  const projector = files
    .filter((file) => file.role === 'projector')
    .map((file) => ({
      name: file.name,
      size: file.size,
      kind: 'projector' as const,
    }));
  const fit = repositoryWeightFit(
    {
      id: 'shared-weights',
      type: 'Model weights',
      complete: true,
      size: total,
      files: weights,
    },
    projector,
    host,
    fitOptions,
  );

  return (
    <RequiredFileEntriesTable label="Required model files">
      {files.map((file) => {
        const weight = file.role === 'weights';
        const { quant: parsed, suffix } = quantization(file.name);
        const quant =
          parsed === 'Other / default'
            ? detectQuant(file.name.split('/').at(-1) ?? file.name)
            : suffix === 'None'
              ? parsed
              : parsed + '_' + suffix;
        return (
          <FileEntryRow
            readOnly
            key={file.name}
            name={
              <span className="font-semibold [overflow-wrap:anywhere]">
                {file.name}
              </span>
            }
            role={
              file.role === 'projector'
                ? 'Projector candidate'
                : file.role === 'draft-head'
                  ? 'Drafting head candidate'
                  : 'Model weights'
            }
            quant={
              weight ? (
                <RepositoryFitBadge
                  quant={quant}
                  estimate={fit.kind}
                  reason={fit.reason}
                  showUnavailable
                />
              ) : quant === 'Unknown' ? (
                '—'
              ) : (
                quant
              )
            }
            size={bytes(file.size)}
            downloaded={
              <span className="block whitespace-normal text-muted-foreground">
                {file.installed
                  ? 'Found locally; verified during import'
                  : file.available_locally
                    ? 'May reuse a matching local file'
                    : 'Will download if still missing'}
              </span>
            }
          />
        );
      })}
    </RequiredFileEntriesTable>
  );
}
