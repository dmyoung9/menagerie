import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  Activity,
  Ban,
  Box,
  Check,
  ClockFading,
  Cpu,
  Download,
  Eye,
  ListFilter,
  MessageSquare,
  OctagonAlert,
  Server,
  TriangleAlert,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { activityTone } from '@/activity-tokens';
import {
  ActivityOutcomeBadge,
  ActivityTypeButton,
} from '@/components/activity-appearance';
import { Button } from '@/components/ui/button';
import { ModelMetadata } from '@/model-summary';
import { modelMetadata } from '@/model-summary-data';
import './badges-and-chips.css';

const meta = { title: 'Foundations/Design proposals' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function Comparison({
  title,
  rule,
  current,
  proposed,
}: {
  title: string;
  rule: string;
  current: ReactNode;
  proposed: ReactNode;
}) {
  return (
    <section className="rounded-lg border bg-card p-3 sm:p-4">
      <h2>{title}</h2>
      <p className="mb-3 text-sm text-muted-foreground">{rule}</p>
      <div className="grid gap-2 md:grid-cols-2 md:gap-3">
        <div
          className="min-w-0 rounded-md border bg-background p-3"
          aria-label={title + ', current'}
          role="group"
        >
          <p className="mb-2 text-xs font-medium text-muted-foreground">
            Current
          </p>
          <div className="flex flex-wrap items-center gap-2">{current}</div>
        </div>
        <div
          className="min-w-0 rounded-md border bg-background p-3"
          aria-label={title + ', proposed'}
          role="group"
        >
          <p className="mb-2 text-xs font-medium text-muted-foreground">
            Proposed
          </p>
          <div className="flex flex-wrap items-center gap-2">{proposed}</div>
        </div>
      </div>
    </section>
  );
}

const statuses = [
  ['active', 'In progress', ClockFading],
  ['success', 'Ready', Check],
  ['cancelled', 'Cancelled', TriangleAlert],
  ['failed', 'Needs attention', OctagonAlert],
  ['stopped', 'Stopped', Ban],
] as const;

const filters = [
  ['request', 'Requests', MessageSquare],
  ['download', 'Model downloads', Download],
] as const;

const completeFilters = [
  filters[0],
  ['download', 'Downloads', Download],
  ['model', 'Models', Box],
  ['engine', 'Engines', Cpu],
  ['deployment', 'Deployments', Server],
  ['system', 'System', Activity],
] as const;

function SegmentedRail({
  selected,
  toggle,
  full = false,
  entries,
  label,
}: {
  selected: readonly string[];
  toggle: (type: string) => void;
  full?: boolean;
  entries?: readonly (typeof completeFilters)[number][];
  label?: string;
}) {
  return (
    <div
      className={
        full
          ? 'proposal-filter-layout proposal-filter-layout--full'
          : 'proposal-filter-layout'
      }
      data-filter-layout
    >
      <div
        className={
          full
            ? 'proposal-filter-rail proposal-filter-rail--full'
            : 'proposal-filter-rail'
        }
        role="group"
        aria-label={label ?? (full ? 'Event filters' : 'Segmented filters')}
        data-filter-rail
      >
        {full && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={selected.length === 0}
            className="proposal-label proposal-segment proposal-segment--all"
            onClick={() => toggle('')}
          >
            <ListFilter aria-hidden="true" /> All
          </Button>
        )}
        {(entries ?? (full ? completeFilters : filters)).map(
          ([type, label, Icon]) => (
            <Button
              type="button"
              key={type}
              variant="ghost"
              size="sm"
              aria-pressed={selected.includes(type)}
              className={`proposal-label proposal-segment ${activityTone[type]}`}
              onClick={() => toggle(type)}
            >
              <Icon aria-hidden="true" /> {label}
            </Button>
          ),
        )}
      </div>
    </div>
  );
}

function toggleFilter(previous: string[], type: string) {
  if (!type) return [];
  return previous.includes(type)
    ? previous.filter((value) => value !== type)
    : [...previous, type];
}

function LabelComparison() {
  const [selected, setSelected] = useState<string[]>(['request', 'download']);
  const [action, setAction] = useState('');
  function toggle(type: string) {
    setSelected((previous) => toggleFilter(previous, type));
  }
  return (
    <article className="space-y-4">
      <header className="max-w-3xl space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          Design proposal · Storybook only
        </p>
        <h1>Badges and chips</h1>
        <p className="text-muted-foreground">
          A rectangle reports state. A standalone pill describes a category. A
          segmented pill groups filters, and action buttons sit outside it.
          Proposed labels share the same text size, icon size, and padding.
        </p>
      </header>
      <section
        className="space-y-3 rounded-lg border bg-card p-3 sm:p-4"
        aria-label="Proposed components together"
      >
        <h2>See them together</h2>
        <div className="grid gap-x-4 gap-y-3 rounded-md border bg-background p-3 sm:grid-cols-3">
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">Status · read only</p>
            <span className="proposal-label proposal-badge" data-tone="success">
              <Check aria-hidden="true" /> Ready
            </span>
          </div>
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">Filter · on / off</p>
            <SegmentedRail selected={selected} toggle={toggle} />
          </div>
          <div className="space-y-1.5">
            <p className="text-xs text-muted-foreground">
              Action · do something
            </p>
            <Button
              type="button"
              size="lg"
              onClick={() => setAction('Demo only: no download started.')}
            >
              <Download aria-hidden="true" /> Download model
            </Button>
          </div>
        </div>
        {action && (
          <p role="status" className="text-sm text-muted-foreground">
            {action}
          </p>
        )}
      </section>
      <Comparison
        title="Status badges"
        rule="Rectangular, with a consistent icon for each status. Stopped stays neutral; Ready stays green."
        current={statuses.map(([outcome, label]) => (
          <ActivityOutcomeBadge key={outcome} outcome={outcome}>
            {label}
          </ActivityOutcomeBadge>
        ))}
        proposed={statuses.map(([outcome, label, Icon]) => (
          <span
            className="proposal-label proposal-badge"
            data-tone={outcome}
            key={outcome}
          >
            <Icon aria-hidden="true" /> {label}
          </span>
        ))}
      />
      <Comparison
        title="Information chips"
        rule="Pill-shaped. A known capability uses its icon; a readable format such as GGUF doesn’t need one."
        current={
          <>
            <ModelMetadata
              metadata={modelMetadata({
                id: 'example/model',
                formats: ['GGUF'],
              })}
            />
            <div className="model-tile">
              <span className="model-tile-chip" data-tone="vision">
                <Eye aria-hidden="true" /> Image input
              </span>
            </div>
          </>
        }
        proposed={
          <>
            <span className="proposal-label proposal-chip" data-tone="stopped">
              GGUF
            </span>
            <span className="proposal-label proposal-chip" data-tone="vision">
              <Eye aria-hidden="true" /> Image input
            </span>
          </>
        }
      />
      <Comparison
        title="Filter chips"
        rule="One shared outline with neutral dividers. Selected filters get their own ink and tint, not their own border."
        current={filters.map(([type, label]) => (
          <ActivityTypeButton
            key={type}
            type={type}
            selected={selected.includes(type)}
            onClick={() => toggle(type)}
          >
            {label}
          </ActivityTypeButton>
        ))}
        proposed={<SegmentedRail selected={selected} toggle={toggle} />}
      />
    </article>
  );
}

export const BadgesAndChips: Story = { render: () => <LabelComparison /> };

const operationFilters = completeFilters.filter(
  ([type]) => type === 'request' || type === 'download' || type === 'system',
);
const resourceFilters = completeFilters.filter(
  ([type]) => type === 'model' || type === 'engine' || type === 'deployment',
);

function ModelFilterExample() {
  const [formats, setFormats] = useState(['gguf']);
  const [availability, setAvailability] = useState('any');
  return (
    <section
      className="min-w-0 space-y-3 rounded-lg border bg-card p-3 sm:p-4"
      aria-label="Example model filter groups"
    >
      <h2>How grouped pills could work for Models</h2>
      <p className="text-sm text-muted-foreground">
        Pick one or both formats. Choose availability separately.
      </p>
      <div className="proposal-filter-groups">
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Format</p>
          <div
            className="proposal-filter-rail"
            role="group"
            aria-label="Model formats"
          >
            {(
              [
                ['gguf', 'GGUF'],
                ['safetensors', 'Safetensors'],
              ] as const
            ).map(([id, name]) => (
              <Button
                type="button"
                variant="ghost"
                key={id}
                aria-pressed={formats.includes(id)}
                className={`proposal-label proposal-segment ${activityTone.model}`}
                onClick={() =>
                  setFormats((previous) => toggleFilter(previous, id))
                }
              >
                {name}
              </Button>
            ))}
          </div>
        </div>
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">Availability</p>
          <div
            className="proposal-filter-rail"
            role="group"
            aria-label="Model availability"
          >
            {(
              [
                ['any', 'Any'],
                ['installed', 'Installed'],
                ['missing', 'Not installed'],
              ] as const
            ).map(([id, name]) => (
              <Button
                type="button"
                variant="ghost"
                key={id}
                aria-pressed={availability === id}
                className={`proposal-label proposal-segment ${activityTone.download}`}
                onClick={() => setAvailability(id)}
              >
                {name}
              </Button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function SegmentedFiltersExample() {
  const [selected, setSelected] = useState<string[]>(['request', 'download']);
  const [action, setAction] = useState(false);
  const toggle = (type: string) =>
    setSelected((previous) => toggleFilter(previous, type));
  return (
    <article className="space-y-4">
      <header className="max-w-2xl space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          Design proposal · Storybook only
        </p>
        <h1>Segmented pill filters</h1>
        <p className="text-muted-foreground">
          Two layouts, one selection. Toggle a filter in either example and
          watch the other update.
        </p>
      </header>
      <section
        className="min-w-0 space-y-3 rounded-lg border bg-card p-3 sm:p-4"
        aria-label="Option A: single grid"
      >
        <div className="space-y-1">
          <h2>A · One grid</h2>
          <p className="text-sm text-muted-foreground">
            All event types share one outline. The desktop bar turns into a grid
            on phones.
          </p>
        </div>
        <SegmentedRail full selected={selected} toggle={toggle} />
      </section>
      <section
        className="min-w-0 space-y-3 rounded-lg border bg-card p-2 sm:p-4"
        aria-label="Option B: grouped pills"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <h2>B · Grouped pills</h2>
            <p className="text-sm text-muted-foreground">
              Each group stays one row tall. Whole pills wrap when space runs
              out.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            aria-label="Clear all event filters"
            disabled={!selected.length}
            onClick={() => toggle('')}
          >
            Clear filters
          </Button>
        </div>
        <div className="proposal-filter-groups" data-filter-groups>
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Operations</p>
            <SegmentedRail
              label="Operations"
              entries={operationFilters}
              selected={selected}
              toggle={toggle}
            />
          </div>
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">Resources</p>
            <SegmentedRail
              label="Resources"
              entries={resourceFilters}
              selected={selected}
              toggle={toggle}
            />
          </div>
        </div>
      </section>
      <p role="status" className="text-sm text-muted-foreground">
        {selected.length
          ? 'Showing: ' +
            completeFilters
              .filter(([type]) => selected.includes(type))
              .map(([, label]) => label)
              .join(', ')
          : 'Showing all event types'}
      </p>
      <section
        className="flex flex-wrap items-center gap-3 rounded-lg border bg-card p-3 sm:p-4"
        aria-label="Status and action for comparison"
      >
        <span className="proposal-label proposal-badge" data-tone="success">
          <Check aria-hidden="true" /> Ready
        </span>
        <Button type="button" size="lg" onClick={() => setAction(true)}>
          <Download aria-hidden="true" /> Download model
        </Button>
        {action && (
          <p className="text-xs text-muted-foreground">
            Demo only: no download started.
          </p>
        )}
      </section>
      <ModelFilterExample />
    </article>
  );
}

export const SegmentedFilters: Story = {
  render: () => <SegmentedFiltersExample />,
};
