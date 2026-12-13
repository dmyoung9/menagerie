import type { Meta, StoryObj } from '@storybook/react-vite';
import { Download, Eye, MessageSquare } from 'lucide-react';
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
  ['active', 'In progress'],
  ['success', 'Ready'],
  ['cancelled', 'Cancelled'],
  ['failed', 'Needs attention'],
  ['stopped', 'Stopped'],
] as const;

const filters = [
  ['request', 'Requests', MessageSquare],
  ['download', 'Model downloads', Download],
] as const;

function LabelComparison() {
  const [selected, setSelected] = useState<string[]>(['request']);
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
        </p>
      </header>
      <Comparison
        title="Status badges"
        rule="Rectangular and text-only. Stopped stays neutral; Ready stays green."
        current={statuses.map(([outcome, label]) => (
          <ActivityOutcomeBadge key={outcome} outcome={outcome}>
            {label}
          </ActivityOutcomeBadge>
        ))}
        proposed={statuses.map(([outcome, label]) => (
          <span
            className="proposal-label proposal-badge"
            data-tone={outcome}
            key={outcome}
          >
            {label}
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
        rule="Pill-shaped and interactive. Use the matching timeline icon. Tap either side to compare the same selection."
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
        proposed={filters.map(([type, label, Icon]) => (
          <Button
            type="button"
            key={type}
            variant="ghost"
            size="sm"
            aria-pressed={selected.includes(type)}
            className={`proposal-label proposal-chip proposal-filter ${activityTone[type]}`}
            onClick={() => toggle(type)}
          >
            <Icon aria-hidden="true" /> {label}
          </Button>
        ))}
      />
    </article>
  );
}

export const BadgesAndChips: Story = { render: () => <LabelComparison /> };
