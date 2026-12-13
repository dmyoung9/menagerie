import { activityTone } from '@/activity-tokens';
import { SegmentedPill, type Segment } from '@/components/label-patterns';
import type { CatalogFormat, CatalogSort } from '@/hooks/use-catalog-search';
import { modelFormatIcon } from '@/model-format-icons';

const formatOptions: readonly Segment<CatalogFormat>[] = [
  { id: '', label: 'All formats', tone: activityTone.model },
  {
    id: 'gguf',
    label: 'GGUF',
    Icon: modelFormatIcon('gguf'),
    tone: activityTone.model,
  },
  {
    id: 'safetensors',
    label: 'Safetensors',
    Icon: modelFormatIcon('safetensors'),
    tone: activityTone.model,
  },
];

const sortOptions: readonly Segment<CatalogSort>[] = [
  { id: 'trending_score', label: 'Trending', tone: activityTone.model },
  { id: 'downloads', label: 'Most downloaded', tone: activityTone.model },
  { id: 'last_modified', label: 'Recently updated', tone: activityTone.model },
];

export function CatalogSearchFilters({
  format,
  sort,
  disabled,
  onFormatChange,
  onSortChange,
}: {
  format: CatalogFormat;
  sort: CatalogSort;
  disabled?: boolean;
  onFormatChange: (value: CatalogFormat) => void;
  onSortChange: (value: CatalogSort) => void;
}) {
  return (
    <div
      className="pattern-pill-groups"
      aria-label="Catalog filters"
      role="group"
    >
      <div className="space-y-1">
        <p className="mb-0 text-xs text-muted-foreground">Format</p>
        <SegmentedPill
          mode="single"
          label="Format"
          options={formatOptions}
          value={format}
          disabled={disabled}
          onChange={onFormatChange}
        />
      </div>
      <div className="space-y-1">
        <p className="mb-0 text-xs text-muted-foreground">Sort</p>
        <SegmentedPill
          mode="single"
          label="Sort"
          options={sortOptions}
          value={sort}
          disabled={disabled}
          onChange={onSortChange}
        />
      </div>
    </div>
  );
}
