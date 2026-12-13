import { InfoChip } from '@/components/label-patterns';
import { modelFormatIcon } from '@/model-format-icons';

export function ModelFormatChip({ format }: { format: string }) {
  const Icon = modelFormatIcon(format);
  return (
    <InfoChip>
      {Icon && <Icon aria-hidden="true" />}
      {format}
    </InfoChip>
  );
}
