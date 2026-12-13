import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { activityTone } from '@/activity-tokens';
import {
  ActivityEventMark,
  ActivityOutcomeBadge,
  ActivityTypeButton,
} from '@/components/activity-appearance';
import { CapabilityBadges } from '@/components/capability-badges';
import {
  RepositoryFitBadge,
  RepositoryFitLegend,
} from '@/components/repository-fit-badge';
import { Button } from '@/components/ui/button';
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
} from '@/components/ui/sidebar';
import { UsageBreakdown } from '@/components/usage-breakdown';
import { ModelCard } from '@/ModelCard';
import { ModelMetadata, ModelMetrics } from '@/model-summary';
import { modelMetadata } from '@/model-summary-data';
import { navigationGroups } from '@/navigation-appearance';

const meta = { title: 'Foundations/Palettes in use' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const eventRecipes = [
  ['request', 'Requests', 'Fuchsia', 'MessageSquare'],
  ['download', 'Model downloads', 'Sky', 'Download'],
  ['engine', 'Engine installs', 'Violet', 'Cpu'],
  ['model', 'Models', 'Emerald', 'Box'],
  ['local-model', 'Local model imports', 'Emerald', 'Box'],
  ['deployment', 'Deployments', 'Indigo', 'Server'],
  ['system', 'System', 'Cyan', 'Activity'],
] as const;

function Swatch({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      {children}
      {label}
    </span>
  );
}

function EventPaletteExample() {
  const [selected, setSelected] = useState<string[]>(
    eventRecipes.map(([id]) => id),
  );
  return (
    <article className="space-y-4">
      <header className="max-w-2xl space-y-2">
        <h1>Events palettes</h1>
        <p className="text-muted-foreground">
          An event’s type is separate from its outcome. The same glyph and
          accent identify it in the timeline and the selected filter. Toggle a
          filter below to see its neutral state. Switch theme in the toolbar to
          see how the ink changes.
        </p>
      </header>
      <ul className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17.5rem),1fr))] gap-3">
        {eventRecipes.map(([type, title, family, icon]) => (
          <li
            key={type}
            className="min-w-0 rounded-lg border bg-card p-3"
            data-palette={type}
          >
            <h2>{title}</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {family} · <code>{icon}</code>
            </p>
            <div className="my-2.5 flex flex-wrap items-center gap-2.5">
              <div className="self-center [&_[data-event-icon]]:mt-0">
                <ActivityEventMark type={type} />
              </div>
              <ActivityTypeButton
                type={type}
                selected={selected.includes(type)}
                onClick={() =>
                  setSelected((previous) =>
                    previous.includes(type)
                      ? previous.filter((value) => value !== type)
                      : [...previous, type],
                  )
                }
              >
                {title}
              </ActivityTypeButton>
            </div>
            <div
              className={`${activityTone[type]} flex flex-wrap gap-x-3 gap-y-1.5 border-t pt-2`}
            >
              <Swatch label="Ink">
                <span
                  data-swatch="ink"
                  className="size-3.5 rounded-sm border bg-[var(--event-ink)]"
                />
              </Swatch>
              <Swatch label="Tint · 15%">
                <span
                  data-swatch="tint"
                  className="size-3.5 rounded-sm border bg-[var(--event-tint)]"
                />
              </Swatch>
              <Swatch label="Border · 35%">
                <span
                  data-swatch="border"
                  className="size-3.5 rounded-sm border border-[color:color-mix(in_oklab,var(--event-ink)_35%,transparent)] bg-transparent"
                />
              </Swatch>
            </div>
          </li>
        ))}
      </ul>
      <section className="rounded-lg border bg-card p-4">
        <h2>Unexpected restart</h2>
        <div className="mt-2 flex flex-wrap items-start gap-2.5">
          <ActivityEventMark type="system" warning />
          <p className="pt-2 text-muted-foreground">
            Amber warning mark · <code>TriangleAlert</code>. This replaces the
            normal cyan system mark when the app detects an unexpected restart.
          </p>
        </div>
      </section>
    </article>
  );
}
export const Events: Story = { render: () => <EventPaletteExample /> };

export const Outcomes: Story = {
  render: () => (
    <section className="max-w-2xl space-y-3">
      <h1>Event outcomes</h1>
      <p className="text-muted-foreground">
        Solid chips show how an operation ended. They don’t borrow the
        event-type tint. Stopped stays neutral so it doesn’t look like Ready.
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {[
          ['active', 'In progress', 'Sky · activity underway'],
          ['success', 'Ready', 'Emerald · successful or ready'],
          ['cancelled', 'Cancelled', 'Amber · stopped by choice'],
          ['failed', 'Needs attention', 'Red · failed or partial'],
          ['stopped', 'Stopped', 'Neutral · runtime stopped'],
        ].map(([outcome, label, usage]) => (
          <li
            key={outcome}
            className="flex flex-wrap items-center gap-2 rounded-md border bg-card p-3"
          >
            <ActivityOutcomeBadge
              outcome={
                outcome as
                  'active' | 'success' | 'cancelled' | 'failed' | 'stopped'
              }
            >
              {label}
            </ActivityOutcomeBadge>
            <span className="text-xs text-muted-foreground">{usage}</span>
          </li>
        ))}
      </ul>
    </section>
  ),
};

const cardExample = {
  id: 'example/Sample-27B-GGUF',
  likes: 520,
  downloads: 8400,
  pipeline_tag: 'text-generation',
};
function ModelPalettes() {
  const [focus, setFocus] = useState(false);
  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <h1>Model cards and capabilities</h1>
        <p className="text-muted-foreground">
          Text uses violet, audio uses blue, vision uses teal, and unclassified
          cards stay neutral. These examples render the model card itself rather
          than recreating its colors.
        </p>
      </header>
      <div className="grid gap-3 sm:grid-cols-2">
        {(
          [
            ['Vision model', 'image'],
            ['Audio model', 'audio'],
            ['Text model', 'text'],
            ['Unclassified model', null],
          ] as const
        ).map(([title, modality]) => (
          <ModelCard
            key={title}
            name={title}
            source="Example publisher"
            facts={[]}
            hints={modality ? [{ input: [modality] }] : []}
            actions={
              <Button variant="outline" size="sm">
                Details
              </Button>
            }
          />
        ))}
      </div>
      <section className="space-y-2">
        <h2>Discovery and installed metrics</h2>
        <p className="text-muted-foreground">
          Only the glyph changes color. Card hover or keyboard focus reveals
          Discover accents; the installed layout uses its installed accents.
        </p>
        <Button
          type="button"
          variant="outline"
          aria-pressed={focus}
          onClick={() => setFocus(!focus)}
        >
          Show hover accents
        </Button>
        <div className="grid gap-2 sm:grid-cols-2">
          <article
            className="discover-result h-auto"
            data-touch-pressed={focus || undefined}
          >
            <h3>Discover</h3>
            <ModelMetadata metadata={modelMetadata(cardExample)} />
            <ModelMetrics row={cardExample} />
          </article>
          <article className="discover-result installed-result h-auto">
            <h3>Installed</h3>
            <ModelMetrics
              row={{ id: cardExample.id }}
              deploymentCount={2}
              quantizationCount={3}
            />
          </article>
        </div>
        <p className="text-xs text-muted-foreground">
          Dotted steps: parameters · heart: likes · arrow: downloads · layers:
          installed quantizations · server: deployments.
        </p>
      </section>
      <section className="space-y-2">
        <h2>Detected capabilities</h2>
        <CapabilityBadges
          showLabels
          hints={{
            input: ['text', 'image', 'audio', 'video'],
            output: ['image', 'audio', 'video'],
            reasoning: true,
            tools: true,
            decision_model: true,
          }}
        />
      </section>
      <section className="space-y-2">
        <h2>Model fit</h2>
        <RepositoryFitLegend />
        <div className="flex flex-wrap gap-2">
          <RepositoryFitBadge quant="Q4_K_M" estimate="fits" />
          <RepositoryFitBadge quant="Q8_0" estimate="offload" />
          <RepositoryFitBadge quant="F16" estimate="exceeds" />
          <RepositoryFitBadge quant="Unknown" showUnavailable />
        </div>
      </section>
    </div>
  );
}
export const Models: Story = { render: () => <ModelPalettes /> };

export const NavigationAndStorage: Story = {
  render: () => (
    <article className="space-y-5">
      <header className="space-y-2">
        <h1>Navigation and storage</h1>
        <p className="text-muted-foreground">
          Sidebar glyphs show their navigation role. They don’t inherit event
          colors. Storage uses color to distinguish categories rather than
          status.
        </p>
      </header>
      <section className="max-w-lg space-y-2">
        <h2>Sidebar icons</h2>
        <SidebarProvider className="min-h-0! flex-col rounded-lg border bg-sidebar p-2 text-sidebar-foreground">
          {navigationGroups.map(({ label, links }) => (
            <section key={label || 'Overview'} className="mb-2">
              {label && (
                <h3 className="px-2 py-1 text-xs text-muted-foreground">
                  {label}
                </h3>
              )}
              <SidebarMenu>
                {links.map(({ id, label: name, icon: Icon }) => (
                  <SidebarMenuItem key={id}>
                    <SidebarMenuButton isActive={id === 'models'}>
                      <Icon aria-hidden="true" />
                      <span>{name}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            </section>
          ))}
        </SidebarProvider>
      </section>
      <section className="max-w-xl space-y-2">
        <h2>Disk usage</h2>
        <UsageBreakdown
          label="Storage palette"
          total={100 * 1024 ** 3}
          rows={[
            ['models', 'Models', 28],
            ['engines', 'Engines', 6],
            ['cache', 'Cache', 8],
            ['partial_downloads', 'Partial downloads', 5],
            ['other', 'Other or reserved', 17],
            ['free', 'Free', 36],
          ].map(([id, label, bytes]) => ({
            id: String(id),
            label: String(label),
            bytes: Number(bytes) * 1024 ** 3,
          }))}
        />
      </section>
    </article>
  ),
};
