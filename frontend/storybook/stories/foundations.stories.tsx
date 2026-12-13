import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { Input } from '@/components/ui/input';
import {
  deploymentColors,
  deploymentIcons,
} from '@/deployment-appearance-options';
import { appIcons } from './icon-registry.generated';

const meta = { title: 'Foundations/Design system' } satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const tokens = {
  Surfaces: [
    'background',
    'foreground',
    'card',
    'card-foreground',
    'popover',
    'popover-foreground',
    'muted',
    'muted-foreground',
  ],
  Actions: [
    'primary',
    'primary-foreground',
    'secondary',
    'secondary-foreground',
    'accent',
    'accent-foreground',
    'destructive',
    'border',
    'input',
    'ring',
  ],
  Charts: ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'],
  Sidebar: [
    'sidebar',
    'sidebar-foreground',
    'sidebar-primary',
    'sidebar-primary-foreground',
    'sidebar-accent',
    'sidebar-accent-foreground',
    'sidebar-border',
    'sidebar-ring',
  ],
};

export const Overview: Story = {
  render: () => (
    <article className="max-w-2xl space-y-6">
      <header className="space-y-2">
        <p className="text-sm font-medium text-muted-foreground">
          Menagerie · Contributor reference
        </p>
        <h1>Design system</h1>
        <p className="text-muted-foreground">
          Explore the components used in the dashboard. Stories use fictional
          data and don’t require Menagerie, an inference engine, or a model
          download.
        </p>
      </header>
      <div className="grid gap-3 sm:grid-cols-2">
        {[
          [
            'Colors',
            'design-system--colors',
            'Semantic tokens, charts, and sidebar palettes.',
          ],
          [
            'Palettes in use',
            'palettes-in-use--events',
            'See the accent, tint, border, and icon together in real app patterns.',
          ],
          [
            'Badges and chips',
            'design-proposals--badges-and-chips',
            'See rectangular status badges, pill-shaped information chips, and actions.',
          ],
          [
            'Segmented pill filters',
            'design-proposals--segmented-filters',
            'Try wrapping groups with multi-select toggles or single-select radios.',
          ],
          [
            'Model card motion',
            'motion-proposals--model-grid',
            'Compare a cascading refresh, spatial reordering, and instant updates.',
          ],
          [
            'Timeline motion',
            'motion-proposals--event-timeline',
            'Compare a quiet fade with a list that makes room for new events.',
          ],
          [
            'Typography',
            'design-system--typography',
            'Outfit headings, Public Sans body, and technical text.',
          ],
          [
            'Icon atlas',
            'design-system--icon-atlas',
            'Search the glyphs imported by the dashboard.',
          ],
          [
            'Deployment appearance',
            'design-system--deployment-appearance',
            'The exact appearance choices in the deployment picker.',
          ],
        ].map(([name, path, description]) => (
          <a
            className="rounded-lg border bg-card p-4 hover:border-ring"
            key={path}
            href={`./?path=/story/foundations-${path}`}
            target="_top"
          >
            <h2>{name}</h2>
            <p className="text-muted-foreground">{description}</p>
          </a>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">
        Use the toolbar to preview light and dark themes or resize the canvas.
        The dashboard itself defaults to dark.
      </p>
    </article>
  ),
};

export const Colors: Story = {
  render: () => (
    <div className="space-y-5">
      <h1>Colors</h1>
      <p className="text-muted-foreground">
        These swatches read the dashboard’s CSS tokens directly. Use the theme
        selector to compare.
      </p>
      {Object.entries(tokens).map(([name, values]) => (
        <section key={name} className="space-y-2">
          <h2>{name}</h2>
          <ul className="storybook-icon-grid">
            {values.map((token) => (
              <li key={token} className="min-w-0 rounded-lg border bg-card p-2">
                <div
                  className="h-12 rounded-md border"
                  style={{ backgroundColor: `var(--${token})` }}
                />
                <code className="mt-1 block break-all text-xs">--{token}</code>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  ),
};

export const Typography: Story = {
  render: () => (
    <section className="max-w-2xl space-y-5">
      <h1>Typography</h1>
      <div className="space-y-3 rounded-lg border bg-card p-4">
        <p className="text-sm text-muted-foreground">
          Outfit Variable · headings
        </p>
        <h1>Explore installed models</h1>
        <h2>One shared runtime</h2>
        <h3>Model loads on the first request</h3>
      </div>
      <div className="space-y-3 rounded-lg border bg-card p-4">
        <p className="text-sm text-muted-foreground">
          Public Sans Variable · body and interface
        </p>
        <p>
          Choose a build that supports the model’s file format. This example has
          two installed quantizations.
        </p>
        <p className="text-xs text-muted-foreground">
          Secondary text · 27B parameters · 8.2 GiB
        </p>
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono">
          example-model-q4
        </code>
      </div>
    </section>
  ),
};

function IconAtlasExample() {
  const [query, setQuery] = useState('');
  const icons = Object.entries(appIcons).filter(([name]) =>
    name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section className="space-y-3">
      <h1>Icon atlas</h1>
      <p className="text-muted-foreground">
        Lucide glyphs imported by the dashboard. Deployment appearance options
        have their own page.
      </p>
      <Input
        aria-label="Search icons"
        placeholder="Search icons"
        className="max-w-xs"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <p role="status" className="text-xs text-muted-foreground">
        {icons.length} icons
      </p>
      <ul className="storybook-icon-grid">
        {icons.map(([name, Icon]) => (
          <li
            key={name}
            className="flex min-w-0 items-center gap-2 rounded-md border bg-card p-2"
          >
            <Icon aria-hidden="true" className="size-5 shrink-0" />
            <code className="break-all text-xs">{name}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}

export const IconAtlas: Story = { render: () => <IconAtlasExample /> };

export const DeploymentAppearance: Story = {
  render: () => (
    <section className="space-y-5">
      <h1>Deployment appearance</h1>
      <div className="grid max-w-lg grid-cols-4 gap-2">
        {deploymentIcons.map(({ id, label, Icon }) => (
          <div
            className="grid justify-items-center gap-1 rounded-md border bg-card p-2 text-center text-xs"
            key={id}
          >
            <Icon className="size-5" aria-hidden="true" />
            {label}
          </div>
        ))}
      </div>
      <div
        className="grid max-w-lg grid-cols-7 gap-1"
        aria-label="Appearance palette"
      >
        {deploymentColors.map(({ id, label, hex, check }) => (
          <div
            className="grid min-h-10 place-items-center rounded-md border text-center text-[10px] leading-tight"
            key={id ?? 'white'}
            title={hex}
            style={{ backgroundColor: hex, color: check }}
          >
            {label}
          </div>
        ))}
      </div>
    </section>
  ),
};
