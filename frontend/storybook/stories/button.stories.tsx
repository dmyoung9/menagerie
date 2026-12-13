import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { LoaderCircle, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';

const meta = {
  title: 'Components/Button',
  component: Button,
  tags: ['autodocs'],
  args: {
    children: 'Load model',
    variant: 'default',
    size: 'default',
    onClick: fn(),
  },
  argTypes: {
    variant: {
      control: 'select',
      options: [
        'default',
        'outline',
        'secondary',
        'ghost',
        'destructive',
        'link',
      ],
    },
    size: {
      control: 'select',
      options: [
        'xs',
        'sm',
        'default',
        'lg',
        'icon-xs',
        'icon-sm',
        'icon',
        'icon-lg',
      ],
    },
    disabled: { control: 'boolean' },
    children: { control: 'text' },
  },
} satisfies Meta<typeof Button>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Playground: Story = {};
export const Variants: Story = {
  render: (args) => (
    <div className="flex flex-wrap items-center gap-2">
      {(
        [
          'default',
          'outline',
          'secondary',
          'ghost',
          'destructive',
          'link',
        ] as const
      ).map((variant) => (
        <Button {...args} variant={variant} key={variant}>
          {variant}
        </Button>
      ))}
      <Button {...args} disabled>
        Unavailable
      </Button>
      <Button {...args} disabled aria-busy="true">
        <LoaderCircle className="animate-spin" /> Loading
      </Button>
      <Button {...args} size="icon" aria-label="Run">
        <Play aria-hidden="true" />
      </Button>
    </div>
  ),
};
