import type { StorybookConfig } from '@storybook/react-vite';
import { fileURLToPath } from 'node:url';
import { mergeConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';

const fromHere = (path: string) =>
  fileURLToPath(new URL(path, import.meta.url));

const config: StorybookConfig = {
  stories: ['../stories/**/*.stories.tsx'],
  addons: ['@storybook/addon-docs', '@storybook/addon-a11y'],
  framework: {
    name: '@storybook/react-vite',
    options: {
      // The preview is not an app server. Never load its env/proxy/build config.
      builder: { viteConfigPath: fromHere('./isolated-vite.config.ts') },
    },
  },
  core: { disableTelemetry: true },
  typescript: { reactDocgen: false },
  async viteFinal(config) {
    return mergeConfig(config, {
      plugins: [tailwindcss()],
      envDir: false,
      resolve: {
        alias: { '@': fromHere('../../src') },
        dedupe: ['react', 'react-dom'],
      },
    });
  },
};

export default config;
