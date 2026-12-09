import { expect, test } from './fixtures';

test('grouped activity keeps task details and filters usable on a narrow screen', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 860 });
  const ts = new Date().setHours(12, 0, 0, 0) / 1000;
  fixture.registry.jobs = [
    {
      id: 'engine',
      revision: 1,
      name: 'Install Prism fixture',
      state: 'RUNNING',
      progress: 'Downloading archive',
      created_at: ts - 80,
      transfer: { done_bytes: 1024 ** 2, total_bytes: 4 * 1024 ** 2 },
    },
    {
      id: 'import',
      revision: 1,
      name: 'Add local model',
      operation: 'local-model',
      state: 'RUNNING',
      progress: 'Fingerprinting model files',
      created_at: ts - 30,
    },
    {
      id: 'failed',
      revision: 1,
      name: 'Download fixture/model',
      operation: 'download',
      repo: 'fixture/model',
      state: 'FAILED',
      error: 'Transfer interrupted',
      created_at: ts - 100,
    },
  ];
  await page.route('**/api/events/stream', async (route) => {
    const stream = [
      {
        seq: 1,
        ts: ts - 25,
        kind: 'state',
        deployment_id: 'ready',
        data: { operation_id: 'launch', to: 'STARTING' },
      },
      {
        seq: 2,
        ts: ts - 20,
        kind: 'state',
        deployment_id: 'ready',
        data: { operation_id: 'launch', to: 'READY' },
      },
      { seq: 3, ts, kind: 'daemon', data: { state: 'ready' } },
    ];
    await route.fulfill({
      contentType: 'text/event-stream',
      body: stream
        .map((event) => `event: operation\ndata: ${JSON.stringify(event)}\n\n`)
        .join(''),
    });
  });
  await page.goto('/#/activity/events');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect(page.getByLabel('Operations running')).toHaveCount(0);
  const today = timeline.getByRole('region', { name: 'Today' });
  await expect(
    today.getByRole('heading', { name: 'Install Prism fixture' }),
  ).toBeVisible();
  await expect(
    today.getByRole('progressbar', {
      name: 'Progress for Install Prism fixture',
    }),
  ).toHaveAttribute('aria-valuenow', '25');
  await expect(
    today.getByRole('progressbar', { name: 'Progress for Add local model' }),
  ).not.toHaveAttribute('aria-valuenow');
  await expect(
    today.getByText('Transfer interrupted', { exact: true }),
  ).toBeHidden();
  await today.getByRole('button', { name: 'View error' }).click();
  await expect(
    timeline.getByText('Transfer interrupted', { exact: true }),
  ).toBeVisible();
  await expect(
    timeline.getByRole('link', { name: 'Review download' }),
  ).toHaveAttribute('href', '#/models/downloads');
  const outcome = timeline.getByRole('combobox', { name: 'Outcome' });
  await outcome.selectOption('failed');
  await expect(
    timeline.getByRole('heading', { name: 'Download fixture/model' }),
  ).toBeVisible();
  await expect(
    today.getByRole('heading', { name: 'Install Prism fixture' }),
  ).toHaveCount(0);
  await timeline.getByRole('button', { name: 'Clear filters' }).click();
  await timeline
    .getByRole('button', { name: 'Deployments', exact: true })
    .click();
  await expect(
    today.getByRole('heading', { name: 'Menagerie started' }),
  ).toHaveCount(0);
  await timeline
    .getByRole('button', { name: 'All activity', exact: true })
    .click();
  const startup = today
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Menagerie started' }) });
  await expect(startup.getByRole('button')).toHaveCount(0);
  const steps = timeline.getByRole('list', { name: 'Observed steps' });
  await expect(steps.getByRole('listitem')).toHaveCount(2);
  await expect(steps.getByText('Ready', { exact: true })).toBeVisible();
  for (const label of ['Deployment', 'Logs']) {
    const action = timeline.getByRole('link', { name: label, exact: true });
    await expect(action).toHaveAttribute('title', label);
    await expect(action.locator('svg')).toBeVisible();
  }
  await expect(
    timeline.getByRole('button', { name: /show steps|hide steps/i }),
  ).toHaveCount(0);
  await page.goto('/#/overview');
  await page.goto('/#/activity/events');
  await expect(steps).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);
});

test('download cancellation stays attached to its Activity row', async ({
  page,
  fixture,
}) => {
  const job = {
    id: 'cancel-in-timeline',
    revision: 1,
    name: 'Download fixture/active',
    repo: 'fixture/active',
    operation: 'download_files',
    state: 'RUNNING',
    created_at: Date.now() / 1000,
    progress: 'Downloading',
  };
  fixture.registry.jobs = [job];
  let calls = 0;
  await page.route('**/api/downloads/cancel-in-timeline/stop', (route) => {
    expect(route.request().method()).toBe('POST');
    calls++;
    job.state = 'STOPPING';
    job.progress = 'Cancelling download…';
    return route.fulfill({ json: job });
  });
  await page.goto('/#/activity/events');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  const row = timeline.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'Download fixture/active' }),
  });
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Cancelling…' })).toBeDisabled();
  expect(calls).toBe(1);
  job.state = 'CANCELLED';
  job.progress = 'Download cancelled';
  await expect(
    row.getByText('Download cancelled', { exact: true }),
  ).toBeVisible();
  await expect(
    row.getByRole('link', { name: 'Review download' }),
  ).toHaveAttribute('href', '#/models/downloads');
});
