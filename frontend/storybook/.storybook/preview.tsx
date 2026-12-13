import type { Preview } from '@storybook/react-vite';
import { useLayoutEffect, type ReactNode } from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/ui/sonner';
import './preview.css';

function PreviewFrame({
  dark,
  children,
}: {
  dark: boolean;
  children: ReactNode;
}) {
  useLayoutEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    return () => document.documentElement.classList.remove('dark');
  }, [dark]);
  return (
    <TooltipProvider>
      <div className="storybook-demo">{children}</div>
      <Toaster
        theme={dark ? 'dark' : 'light'}
        position="top-right"
        closeButton
      />
    </TooltipProvider>
  );
}

const preview: Preview = {
  globalTypes: {
    theme: {
      description: 'Menagerie theme',
      toolbar: {
        icon: 'contrast',
        items: ['dark', 'light'],
        dynamicTitle: true,
      },
    },
  },
  initialGlobals: { theme: 'dark' },
  parameters: {
    layout: 'fullscreen',
    options: {
      storySort: {
        order: [
          'Foundations',
          [
            'Design system',
            [
              'Overview',
              'Colors',
              'Typography',
              'Icon Atlas',
              'Deployment Appearance',
            ],
          ],
          'Components',
          'Menagerie',
        ],
      },
    },
    backgrounds: { disable: true },
    controls: { expanded: true },
    viewport: {
      options: {
        compact: {
          name: 'Compact phone',
          styles: { width: '320px', height: '800px' },
        },
        phone: { name: 'Phone', styles: { width: '390px', height: '844px' } },
        tablet: {
          name: 'Tablet',
          styles: { width: '768px', height: '1024px' },
        },
        desktop: {
          name: 'Desktop',
          styles: { width: '1440px', height: '900px' },
        },
      },
    },
    a11y: { test: 'todo' },
  },
  decorators: [
    (Story, context) => (
      <PreviewFrame dark={context.globals.theme !== 'light'}>
        <Story />
      </PreviewFrame>
    ),
  ],
};

export default preview;
