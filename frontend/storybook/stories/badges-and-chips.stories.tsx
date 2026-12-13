import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  Ban,
  Check,
  ClockFading,
  Download,
  Eye,
  MessageSquare,
  OctagonAlert,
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

function ProposedFilter({
  entry: [type, label, Icon],
  selected,
  toggle,
}: {
  entry: (typeof filters)[number];
  selected: boolean;
  toggle: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-pressed={selected}
      className={`proposal-label proposal-chip proposal-filter ${activityTone[type]}`}
      onClick={toggle}
    >
      <Icon aria-hidden="true" /> {label}
      <span
        className="proposal-filter-selection"
        data-selection-marker
        aria-hidden="true"
      >
        <Check />
      </span>
    </Button>
  );
}

function LabelComparison() {
  const [selected, setSelected] = useState<string[]>(['request']);
  const [action, setAction] = useState('');
  function toggle(type: string) {
    setSelected((prev) =>
      prev.includes(type)
        ? prev.filter((value) => value !== type)
        : [...prev, type],
    );
  }
  return (
    <article className="space-y-4">
      <header className="max-w-3xl space-y-2">
        <p className="text-xs font-medium text-muted-foreground">
          Design proposal · Storybook only
        </p>
        <h1>Badges and chips</h1>
        <p className="text-muted-foreground">
          A rectangle tells you the state. A pill tells you the category or
          filter. Both use colored ink, a tinted background, and a quiet border.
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
            <ProposedFilter
              entry={filters[0]}
              selected={selected.includes('request')}
              toggle={() => toggle('request')}
            />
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
        rule="Pill-shaped and interactive. The leading timeline icon identifies the category; the trailing check marks selection. Tap either side to compare the same selection."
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
        proposed={filters.map((entry) => (
          <ProposedFilter
            key={entry[0]}
            entry={entry}
            selected={selected.includes(entry[0])}
            toggle={() => toggle(entry[0])}
          />
        ))}
      />
    </article>
  );
}

export const BadgesAndChips: Story = { render: () => <LabelComparison /> };
