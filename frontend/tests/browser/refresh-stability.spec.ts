import { expect, test } from './fixtures';

test('overview first paint does not wait for inventory or history', async ({
  page,
}) => {
  const paths: string[] = [];
  page.on('request', (request) => paths.push(new URL(request.url()).pathname));
  // An optional inventory read never blocks the useful live Overview.
  let complete!: () => void;
  const optionalRead = new Promise<void>((resolve) => {
    complete = resolve;
  });
  await page.route('**/api/registry/models', async (route) => {
    await optionalRead;
    await route.fallback();
  });
  await page.goto('/#/overview');
  await expect(page.getByRole('heading', { name: 'Right now' })).toBeVisible();
  expect(paths).not.toContain('/api/history/metrics');
  expect(paths).not.toContain('/api/registry/deployments');
  complete();
  await page.goto('/#/hardware');
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toBeVisible();
  await expect
    .poll(() => paths.filter((p) => p === '/api/history/metrics').length)
    .toBe(1);
});

test('loading, true empty, and automatic recovery are distinct', async ({
  page,
}) => {
  let reply: 'hold' | 'empty' | 'fail' = 'hold';
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route('**/api/registry/models', async (route) => {
    if (reply === 'hold') await held;
    if (reply === 'fail')
      return route.fulfill({
        status: 503,
        json: { error: 'Temporary failure' },
      });
    return route.fulfill({ json: [] });
  });
  await page.goto('/#/models');
  const freshness = page.getByRole('status', { name: 'Data freshness' });
  await expect(freshness).toContainText('Loading this view');
  await expect(
    page.getByRole('heading', { name: 'No models yet' }),
  ).toHaveCount(0);
  reply = 'empty';
  resume();
  await expect(
    page.getByRole('heading', { name: 'No models yet' }),
  ).toBeVisible();
  await expect(freshness).toContainText('Connected to server (2.0.0)');
  await expect(
    page.locator('main').getByRole('status', { name: 'Data freshness' }),
  ).toHaveCount(0);

  // Drive the same foreground wake as returning to a tab.
  reply = 'fail';
  const failedRefresh = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/registry/models' &&
      response.status() === 503,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await failedRefresh;
  await expect(freshness).toContainText('Showing last update');
  await expect(
    page.getByRole('heading', { name: 'No models yet' }),
  ).toBeVisible();
  reply = 'empty';
  await expect(freshness).toContainText('Connected to server (2.0.0)');
});

test('a telemetry refresh leaves the model workspace in place', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/overview');
  const workspace = page.getByRole('region', { name: 'Your model workspace' });
  const live = page.getByRole('region', { name: 'Right now' });
  await expect(live).toContainText('Current hardware readings');
  const before = await workspace.boundingBox();
  fixture.host.stale = true;
  fixture.host.ts += 3;
  await expect(live).toContainText('Last hardware readings');
  const after = await workspace.boundingBox();
  expect(after?.y).toBe(before?.y);
  fixture.host.stale = false;
  fixture.host.ts += 3;
  await expect(live).toContainText('Current hardware readings');
  expect((await workspace.boundingBox())?.y).toBe(before?.y);
});

test('on mobile freshness is in the navigation drawer without a second page banner', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/overview');
  await expect(page.getByRole('heading', { name: 'Right now' })).toBeVisible();
  await expect(
    page.getByRole('status', { name: 'Data freshness' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Toggle Sidebar' }).click();
  await expect(
    page.getByRole('status', { name: 'Data freshness' }),
  ).toContainText('Connected to server (2.0.0)');
  await expect(
    page.locator('main').getByRole('status', { name: 'Data freshness' }),
  ).toHaveCount(0);
});

test('fresh hardware remains current when the status endpoint fails', async ({
  page,
  fixture,
}) => {
  let fail = false;
  await page.route('**/api/status', (route) =>
    fail
      ? route.fulfill({ status: 503, json: { detail: 'Temporarily busy' } })
      : route.fallback(),
  );
  await page.route('**/api/events/stream?*', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: `event: telemetry\ndata: ${JSON.stringify({
        ...fixture.host,
        cpu_percent: fail ? 53 : 28,
        ts: Date.now() / 1000,
        publication_ts: Date.now() / 1000,
      })}\n\n`,
    }),
  );
  await page.goto('/#/overview');
  const live = page.getByRole('region', { name: 'Right now' });
  await expect(live).toContainText('Current hardware readings');
  fail = true;
  await expect(live).toContainText('Fetching current request activity');
  await expect(live).toContainText('53%');
  await expect(live).toContainText('Current hardware readings');
});
