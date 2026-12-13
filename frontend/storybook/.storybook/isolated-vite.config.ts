// This preview has no Menagerie backend, workspace environment, or proxy.
import { defineConfig } from 'vite';

export default defineConfig({
  envDir: false,
  build: { outDir: process.env.STORYBOOK_SMOKE_DIR ?? 'storybook-static' },
  server: {
    watch: { ignored: ['**/storybook-static/**', '**/test-results/**'] },
  },
});
