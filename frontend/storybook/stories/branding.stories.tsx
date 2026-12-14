import type { Meta, StoryObj } from '@storybook/react-vite';
import { BrandIcon } from '../../src/components/brand-icon';

const sizes = [
  { size: 16, label: 'Browser tab' },
  { size: 24, label: 'Mobile header' },
  { size: 32, label: 'Sidebar · desktop small icon' },
  { size: 48, label: 'Desktop' },
  { size: 64, label: 'Desktop large icon' },
  { size: 128, label: 'Application launcher' },
  { size: 256, label: 'Executable and installer' },
];

function Gallery() {
  return (
    <main className="mx-auto max-w-5xl space-y-6 px-2 py-6 sm:px-6">
      <header className="space-y-2">
        <h1 className="text-3xl font-semibold">Menagerie branding</h1>
        <p className="text-muted-foreground">Intelligence, unleashed.</p>
      </header>
      <p className="max-w-prose text-muted-foreground">
        The compact arch keeps its shape at tab and mobile sizes. The full
        gateway adds the column detail and smaller sparks at larger sizes.
      </p>
      <ul className="flex list-none flex-wrap gap-4 p-0">
        {sizes.map(({ size, label }) => (
          <li
            key={size}
            className="flex min-w-32 flex-col items-center gap-3 rounded-lg border bg-card p-2 sm:p-4"
          >
            <BrandIcon size={size} />
            <span className="font-mono text-sm">{size} px</span>
            <span className="text-center text-xs text-muted-foreground">
              {label}
            </span>
          </li>
        ))}
      </ul>
    </main>
  );
}

const meta = {
  title: 'Foundations/Branding',
  component: Gallery,
} satisfies Meta<typeof Gallery>;
export default meta;

export const Gateway: StoryObj<typeof meta> = {};
