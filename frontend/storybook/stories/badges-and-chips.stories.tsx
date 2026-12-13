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
  ...filters,
  ['model', 'Models', Box],
  ['engine', 'Engines', Cpu],
  ['deployment', 'Deployments', Server],
  ['system', 'System', Activity],
] as const;

function SegmentedRail({
  selected,
  toggle,
  full = false,
}: {
  selected: readonly string[];
  toggle: (type: string) => void;
  full?: boolean;
}) {
  return (
    <div className="proposal-filter-scroll" data-filter-scroll>
      <div
        className="proposal-filter-rail"
        role="group"
        aria-label={full ? 'Event filters' : 'Segmented filters'}
        data-filter-rail
      >
        {full && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={selected.length === 0}
            className="proposal-label proposal-segment"
            onClick={() => toggle('')}
          >
            <ListFilter aria-hidden="true" /> All
          </Button>
        )}
        {(full ? completeFilters : filters).map(([type, label, Icon]) => (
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
        ))}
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
        rule="One shared pill. Each filter keeps its icon and lights up in its own color when selected. Tap either side to compare the same selection."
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

function SegmentedFiltersExample() {
  const [selected, setSelected] = useState<string[]>(['request', 'download']);
  const [action, setAction] = useState(false);
  return (
    <article className="space-y-4">
      <header className="max-w-2xl space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          Design proposal · Storybook only
        </p>
        <h1>Segmented pill filters</h1>
        <p className="text-muted-foreground">
          One connected control for event types. Toggle several at once, or pick
          All to clear the selection. The full bar scrolls on narrow screens.
        </p>
      </header>
      <section
        className="min-w-0 space-y-4 rounded-lg border bg-card p-3 sm:p-4"
        aria-label="Example Events controls"
      >
        <SegmentedRail
          full
          selected={selected}
          toggle={(type) =>
            setSelected((previous) => toggleFilter(previous, type))
          }
        />
        <p role="status" className="text-sm text-muted-foreground">
          {selected.length
            ? 'Showing: ' +
              completeFilters
                .filter(([type]) => selected.includes(type))
                .map(([, label]) => label)
                .join(', ')
            : 'Showing all event types'}
        </p>
        <div className="flex flex-wrap items-center gap-3 border-t pt-3">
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
        </div>
      </section>
    </article>
  );
}

export const SegmentedFilters: Story = {
  render: () => <SegmentedFiltersExample />,
};
