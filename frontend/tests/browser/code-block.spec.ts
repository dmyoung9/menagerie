import { pickOption } from './pick-option';
import { test, expect } from './fixtures';

const repo = 'fixture/publisher-card';
const revision = '9217f5db79a29953eb74d5343926648285ec7e67';
const cardRoute = '**/api/catalog/hf/readme?**';
const hostile = '<img src=x onerror="document.body.dataset.executed=1">';

test.describe('mobile code blocks', () => {
  test.use({
    viewport: { width: 360, height: 800 },
    hasTouch: true,
    isMobile: true,
    permissions: ['clipboard-read', 'clipboard-write'],
  });

  test('Connections highlights a command and supports touch, keyboard, wrap and exact copy', async ({
    page,
  }) => {
    await page.goto('/#/connections');
    await page.getByText('Example request', { exact: true }).click();
    const copy = page.getByRole('button', { name: 'Copy example request' });
    const block = page
      .locator('[data-slot="code-block"]')
      .filter({ has: copy });
    const content = block.getByRole('region', { name: 'Shell' });
    await expect(content.locator('.hljs-string').first()).toBeVisible();
    const raw = await content.locator('code').textContent();
    expect(raw).toMatch(/^curl http.*\\\n {2}-H /);

    const wrap = block.getByRole('button', { name: 'Wrap lines' });
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    await wrap.tap();
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    expect(
      await content.evaluate((el) => el.scrollWidth > el.clientWidth),
    ).toBe(true);
    await wrap.focus();
    await page.keyboard.press('Space');
    await expect(wrap).toHaveAttribute('aria-pressed', 'true');
    expect(
      await content.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.keyboard.press('Tab');
    await expect(copy).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(block.getByRole('status')).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(raw);
    await page.keyboard.press('Tab');
    await expect(content).toBeFocused();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(360);
  });

  test('installed publisher fences use safe token text and preserve blank lines when copied', async ({
    page,
    fixture,
  }) => {
    Object.assign(fixture.registry.models[0], {
      source: 'huggingface',
      repo,
      source_revision: revision,
    });
    const json = '{\n  "value": 1,\n\n  "notes": "A safe example"\n}';
    const markdown = [
      '# Pinned publisher examples',
      '',
      '```json',
      json,
      '```',
      '',
      '```unlisted-grammar',
      hostile,
      '```',
      '',
      'Keep `inline` code intact.',
    ].join('\n');
    await page.route(cardRoute, (route) =>
      route.fulfill({ json: { repo, revision, content: markdown } }),
    );
    await page.goto('/#/models/installed/model');
    await page.getByRole('button', { name: 'Model card', exact: true }).click();
    const article = page.getByRole('article', {
      name: `Model README for ${repo}`,
    });
    const supported = article.getByRole('region', { name: 'json code' });
    const unknown = article.getByRole('region', {
      name: 'unlisted-grammar code',
    });
    await expect(supported.locator('.hljs-number')).toHaveText('1');
    await expect(supported.locator('[data-line="3"]')).toHaveText('');
    await expect(unknown.locator('code')).toContainText(hostile);
    await expect(unknown.locator('code span, img, script')).toHaveCount(0);
    await expect(article.locator('p > code')).toHaveText('inline');
    const copy = article.getByRole('button', { name: 'Copy code' }).first();
    await copy.tap();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      json + '\n',
    );
    await article.getByRole('button', { name: 'Copy code' }).last().tap();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      hostile + '\n',
    );
    expect(await page.locator('body').getAttribute('data-executed')).toBeNull();
  });
});

test('both theme palettes retain syntax styling and visible controls', async ({
  page,
}) => {
  await page.goto('/#/connections');
  await page.getByText('Example request', { exact: true }).click();
  const block = page.locator('[data-slot="code-block"]').first();
  const token = block.locator('.hljs-string').first();
  await expect(token).toBeVisible();
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  const light = await token.evaluate((el) => getComputedStyle(el).color);
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  const dark = await token.evaluate((el) => getComputedStyle(el).color);
  expect(dark).not.toBe(light);
  expect(
    await block.getByRole('button', { name: 'Wrap lines' }).isVisible(),
  ).toBe(true);
});

test('deployment logs follow the tail, pause when scrolled up, and resume at the bottom', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const highlightRequests: string[] = [];
  page.on('request', (request) => {
    const url = request.url();
    if (/code-block-highlight|highlight\.js|lowlight/.test(url)) {
      highlightRequests.push(url);
    }
  });
  let log = Array.from(
    { length: 2400 },
    (_, i) => `[${i}]  ${'large retained log entry '.repeat(7)} [redacted]`,
  ).join('\n');
  await page.route('**/api/deployments/*/logs', (route) =>
    route.fulfill({ json: { text: log, raw: 'not displayed' } }),
  );
  await page.goto('/#/deployments/ready/logs');
  const content = page.getByRole('region', { name: 'Deployment logs' });
  await expect(content).toBeVisible();
  await expect(
    content.locator('xpath=ancestor::*[@data-slot="card"]'),
  ).toHaveCount(0);
  const code = content.locator('code');
  await expect.poll(() => code.textContent()).toBe(log);
  expect(
    await code.evaluate((el) => Array.from(el.childNodes, (n) => n.nodeType)),
  ).toEqual([3]);
  const distanceFromBottom = () =>
    content.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
  log += '\nfirst update [redacted]\n';
  await expect(code).toContainText('first update [redacted]');
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);

  await content.evaluate((el) => (el.scrollTop = 150));
  log += '\n\nfinal [redacted]\n';
  await expect
    .poll(async () =>
      (await code.textContent())?.endsWith('final [redacted]\n'),
    )
    .toBe(true);
  expect(await content.evaluate((el) => el.scrollTop)).toBe(150);
  await content.press('End');
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
  log += '\nfollow resumed [redacted]\n';
  await expect(code).toContainText('follow resumed [redacted]');
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
  expect(highlightRequests).toEqual([]);
  await page.getByRole('button', { name: 'Copy deployment logs' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Copied' }),
  ).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(log);
});

test('pool logs use the same unframed viewer and retain model switching', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route('**/api/deployments/*/logs', (route) =>
    route.fulfill({
      json: {
        text: (
          new URL(route.request().url()).pathname.split('/')[3] + ' log\n'
        ).repeat(80),
      },
    }),
  );
  await page.goto('/#/deployments/pool/logs');
  const content = page.getByRole('region', { name: 'Deployment logs' });
  await expect(content).toContainText('ready log');
  const distanceFromBottom = () =>
    content.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
  await content.evaluate((el) => (el.scrollTop = 0));
  await expect(
    content.locator('xpath=ancestor::*[@data-slot="card"]'),
  ).toHaveCount(0);
  await pickOption(
    page.getByRole('button', { name: 'Model', exact: true }),
    'idle',
  );
  await expect(content).toContainText('idle log');
  await expect.poll(distanceFromBottom).toBeLessThanOrEqual(1);
  await expect(
    page.getByRole('button', { name: 'Copy deployment logs' }),
  ).toBeVisible();
});
