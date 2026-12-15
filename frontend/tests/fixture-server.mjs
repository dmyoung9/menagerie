// Run inside serve-fixtures.mjs's isolated environment, including Vite plugins.
import { join } from 'node:path';
import { build, createServer, preview } from 'vite';

const root = process.env.MENAGERIE_FIXTURE_ENV_DIR;
if (!root) throw new Error('Start fixtures through serve-fixtures.mjs');
const server = {
  host: '127.0.0.1',
  port: Number(process.argv[2]),
  strictPort: true,
};
const mode = 'fixture';
if (process.argv[3] === 'dev') {
  const dev = await createServer({ mode, server });
  await dev.listen();
  dev.printUrls();
} else {
  // Routing disables the browser HTTP cache. Bundle both pages once so each
  // fresh context doesn't have to intercept hundreds of module requests.
  const outDir = join(root, 'site');
  await build({
    mode,
    build: {
      outDir,
      emptyOutDir: false,
      minify: false,
      reportCompressedSize: false,
      rollupOptions: { input: ['index.html', 'tests/effects.html'] },
    },
  });
  const site = await preview({ mode, build: { outDir }, preview: server });
  site.printUrls();
}
