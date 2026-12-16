import { build } from 'vite';
import { test, expect } from './network';
import { encodeShare } from '../../src/share-links';

test('Pages previews fragments offline and offers only validated native targets', async ({
  page,
  context,
}) => {
  const output = await build({
    root: 'landing',
    configFile: false,
    envFile: false,
    publicDir: false,
    base: './',
    logLevel: 'error',
    build: { write: false },
  });
  if (!('output' in output)) throw new Error('Expected a single page bundle');
  const base = 'https://dmyoung9.github.io/menagerie/';
  const requests: string[] = [];
  await page.route(base + '**', (route) => {
    const request = route.request().url();
    requests.push(request);
    const name = request.slice(base.length) || 'index.html';
    const asset = output.output.find((file) => file.fileName === name);
    if (!asset) return route.abort();
    return route.fulfill({
      contentType: name.endsWith('.html')
        ? 'text/html'
        : name.endsWith('.css')
          ? 'text/css'
          : 'text/javascript',
      body: asset.type === 'chunk' ? asset.code : Buffer.from(asset.source),
    });
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 360, height: 800 });
  const repo = 'example-labs/Sparrow-GGUF';
  await page.goto(base + '#m/' + repo);
  const open = page.getByRole('link', { name: 'Open in Menagerie' });
  await expect(open).toHaveAttribute(
    'href',
    `menagerie://open/models/repo/${repo}?view=about`,
  );
  const payload = encodeShare({
    v: 1,
    kind: 'deployment',
    name: 'Example setup',
    model: { repo, revision: 'a'.repeat(40), sha256: 'b'.repeat(64) },
    runtime: { engine: 'llama.cpp' },
    config: {},
    omitted: false,
    policy: {
      idle_timeout: 300,
      queue_timeout: 10,
      priority: 50,
      allow_eviction: false,
    },
  });
  const link = base + '#d/' + payload;
  await page.goto(link);
  await expect(
    page.getByRole('heading', { name: 'Example setup' }),
  ).toBeVisible();
  await expect(open).toHaveAttribute(
    'href',
    'menagerie://open/share?deployment=' + payload,
  );
  await page.getByRole('button', { name: 'Copy link' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(link);
  await page.goto(base + '#d/invalid');
  await expect(
    page.getByRole('heading', { name: 'Invalid share link' }),
  ).toBeVisible();
  await expect(page.locator('[href^="menagerie:"]')).toHaveCount(0);
  expect(
    requests.every((url) => url === base || url.startsWith(base + 'assets/')),
  ).toBe(true);
});
