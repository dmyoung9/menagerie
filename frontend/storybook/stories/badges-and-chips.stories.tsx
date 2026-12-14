import { CatalogSearchFilters } from '@/components/catalog-search-filters';
import type { CatalogFormat, CatalogSort } from '@/hooks/use-catalog-search';
import {
  ActivityOutcomeFilters,
  type ActivityOutcomeFilter,
} from '@/components/activity-outcome-filters';
import { FileTypeChip } from '@/components/file-inventory';
import { ModelFormatChip } from '@/components/model-format-chip';
import { modelFormatIcon } from '@/model-format-icons';
import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  Activity,
  Box,
  Cpu,
  Download,
  Eye,
  ListFilter,
  MessageSquare,
  Server,
} from 'lucide-react';
import { useState } from 'react';
import { activityTone } from '@/activity-tokens';
import { Button } from '@/components/ui/button';
import {
  InfoChip,
  SegmentedPill,
  StatusBadge,
} from '@/components/label-patterns';
import { statuses } from './label-patterns';

const meta = {
  title: 'Foundations/Badges, chips and filters',
  id: 'foundations-design-proposals', // Keep previously shared Storybook links working.
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const eventSegments = (
  [
    ['request', 'Requests', MessageSquare],
    ['download', 'Downloads', Download],
    ['system', 'System', Activity],
    ['model', 'Models', Box],
    ['engine', 'Engines', Cpu],
    ['deployment', 'Deployments', Server],
  ] as const
).map(([id, label, Icon]) => ({ id, label, Icon, tone: activityTone[id] }));

function LabelsExample() {
  const [selected, setSelected] = useState(['request', 'download']);
  const [action, setAction] = useState(false);
  return (
    <article className="space-y-4">
      <header className="max-w-2xl space-y-2">
        <h1>Badges and chips</h1>
        <p className="text-muted-foreground">
          Badges report state. Chips describe a category. Segmented pills make
          selections, and buttons perform actions.
        </p>
      </header>
      <section
        aria-label="Status badges"
        className="space-y-2 rounded-lg border bg-card p-3 sm:p-4"
      >
        <h2>Status badges</h2>
        <p className="text-sm text-muted-foreground">
          Rectangular, read-only, and paired with a status icon. Stopped stays
          neutral; Ready stays green.
        </p>
        <div className="flex flex-wrap gap-2">
          {statuses.map(([tone]) => (
            <StatusBadge key={tone} tone={tone} />
          ))}
        </div>
      </section>
      <section
        aria-label="Information chips"
        className="space-y-2 rounded-lg border bg-card p-3 sm:p-4"
      >
        <h2>Information chips</h2>
        <p className="text-sm text-muted-foreground">
          Pill-shaped and read-only. Format glyphs match the filter controls.
        </p>
        <div className="flex flex-wrap gap-2">
          <ModelFormatChip format="GGUF" />
          <ModelFormatChip format="Safetensors" />
          <InfoChip tone="vision">
            <Eye aria-hidden="true" /> Image input
          </InfoChip>
        </div>
      </section>
      <section
        aria-label="File type chips"
        className="space-y-2 rounded-lg border bg-card p-3 sm:p-4"
      >
        <h2>File type chips</h2>
        <p className="text-sm text-muted-foreground">
          The same file categories appear in Discover and Installed.
        </p>
        <div className="flex flex-wrap gap-2">
          {[
            'Model weights',
            'Projector candidate',
            'Drafting head candidate',
            'Chat template',
            'Configuration',
            'Tokenizer',
            'Documentation',
            'Other',
          ].map((role) => (
            <FileTypeChip key={role} role={role} />
          ))}
        </div>
      </section>
      <section
        aria-label="Labels, filters, and actions together"
        className="space-y-2 rounded-lg border bg-card p-3 sm:p-4"
      >
        <h2>See them together</h2>
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge tone="success" />
          <ModelFormatChip format="GGUF" />
          <SegmentedPill
            label="Event filters"
            options={eventSegments.slice(0, 2)}
            mode="multiple"
            value={selected}
            onChange={setSelected}
          />
          <Button type="button" size="lg" onClick={() => setAction(true)}>
            <Download aria-hidden="true" /> Download model
          </Button>
        </div>
        {action && (
          <p role="status" className="text-sm text-muted-foreground">
            Demo only: no download started.
          </p>
        )}
      </section>
    </article>
  );
}

export const BadgesAndChips: Story = { render: () => <LabelsExample /> };

const formatOptions = [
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
const availabilityOptions = [
  { id: 'any', label: 'Any', tone: activityTone.download },
  { id: 'installed', label: 'Installed', tone: activityTone.download },
  { id: 'missing', label: 'Not installed', tone: activityTone.download },
];

function SegmentedFiltersExample() {
  const [selected, setSelected] = useState(['request', 'download']);
  const [outcomes, setOutcomes] = useState<ActivityOutcomeFilter[]>([]);
  const [catalogFormat, setCatalogFormat] = useState<CatalogFormat>('');
  const [catalogSort, setCatalogSort] = useState<CatalogSort>('trending_score');
  const [formats, setFormats] = useState(['gguf']);
  const [availability, setAvailability] = useState('any');
  const updateGroup = (options: typeof eventSegments, next: string[]) =>
    setSelected((previous) => [
      ...previous.filter((id) => !options.some((option) => option.id === id)),
      ...next,
    ]);
  const operations = eventSegments.slice(0, 3);
  const resources = eventSegments.slice(3);
  return (
    <article className="space-y-4">
      <header className="max-w-2xl space-y-2">
        <h1>Segmented pill filters</h1>
        <p className="text-muted-foreground">
          Use short groups of related choices. Whole pills wrap onto the next
          line. A selected segment outlines the edge next to an unselected
          segment; neighboring selected fills touch without a divider.
        </p>
      </header>
      <section
        aria-label="Event filter groups"
        className="min-w-0 space-y-3 rounded-lg border bg-card p-2 sm:p-4"
      >
        <div>
          <h2>Events</h2>
          <p className="text-sm text-muted-foreground">
            Multi-select across groups. All resets types and outcomes.
          </p>
        </div>
        <div className="pattern-pill-groups pattern-pill-groups--compact">
          <div className="self-end">
            <SegmentedPill
              mode="multiple"
              label="All activity"
              options={[
                {
                  id: 'all',
                  label: 'All',
                  Icon: ListFilter,
                  tone: '[--event-ink:var(--foreground)]',
                },
              ]}
              value={selected.length || outcomes.length ? [] : ['all']}
              onChange={() => {
                setSelected([]);
                setOutcomes([]);
              }}
            />
          </div>
          {(
            [
              ['Operations', operations],
              ['Resources', resources],
            ] as const
          ).map(([label, options]) => (
            <div key={label} className="space-y-1">
              <p className="text-xs text-muted-foreground">{label}</p>
              <SegmentedPill
                label={label}
                options={options}
                mode="multiple"
                value={selected}
                onChange={(next) => updateGroup(options, next)}
              />
            </div>
          ))}
        </div>
        <ActivityOutcomeFilters value={outcomes} onChange={setOutcomes} />
        <p role="status" className="text-sm text-muted-foreground">
          {selected.length
            ? 'Showing: ' +
              eventSegments
                .filter(({ id }) => selected.includes(id))
                .map(({ label }) => label)
                .join(', ')
            : 'Showing all event types'}
        </p>
      </section>
      <section
        aria-label="Discover filter groups"
        className="min-w-0 space-y-3 rounded-lg border bg-card p-2 sm:p-4"
      >
        <h2>Discover</h2>
        <CatalogSearchFilters
          format={catalogFormat}
          sort={catalogSort}
          onFormatChange={setCatalogFormat}
          onSortChange={setCatalogSort}
        />
      </section>
      <section
        aria-label="Model filter groups"
        className="min-w-0 space-y-3 rounded-lg border bg-card p-2 sm:p-4"
      >
        <h2>Models</h2>
        <p className="text-sm text-muted-foreground">
          Toggle either format independently. Choose one availability option.
        </p>
        <div className="pattern-pill-groups">
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Formats</p>
            <SegmentedPill
              label="Model formats"
              options={formatOptions}
              mode="multiple"
              value={formats}
              onChange={setFormats}
            />
          </div>
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Availability</p>
            <SegmentedPill
              label="Model availability"
              options={availabilityOptions}
              mode="single"
              value={availability}
              onChange={setAvailability}
            />
          </div>
        </div>
      </section>
    </article>
  );
}

export const SegmentedFilters: Story = {
  render: () => <SegmentedFiltersExample />,
};
