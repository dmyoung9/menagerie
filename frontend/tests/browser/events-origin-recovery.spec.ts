import { expect, test } from './fixtures';

const creationTime = Date.UTC(2025, 6, 1, 9, 56) / 1000;
const endpoint = '**/api/events/origins?*';
const original = {
  seq: 25,
  ts: creationTime,
  deployment_id: 'missing-101',
  kind: 'deployment_created',
  data: {
    name: 'First title',
    resource: 'deployment',
  },
};

test('looks up only missing origins in bounded batches and opens a historical creation on demand', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 900 });
  fixture.sets = [];
  const now = Date.now() / 1000;
  const requests: number[][] = [];
  const rows = [
    {
      seq: 1,
      ts: now - 100,
      kind: 'deployment_created',
      deployment_id: 'recent',
      data: { name: 'Recent resource', resource: 'deployment' },
    },
    {
      seq: 103,
      ts: now - 3,
      kind: 'deployment_removed',
      deployment_id: 'recent',
      data: { name: 'Recent resource' },
    },
    {
      seq: 104,
      ts: now - 2,
      kind: 'deployment_configuration',
      deployment_id: 'idle',
      data: { name: 'Current resource', resource: 'deployment' },
    },
    ...Array.from({ length: 51 }, (_, index) => ({
      seq: 101 - index,
      ts: now - index - 4,
      kind: 'deployment_removed',
      deployment_id: 'missing-' + (101 - index),
      data: { name: 'Removed ' + (101 - index) },
    })),
  ];
  await page.route('**/api/events/stream?*', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: rows
        .map((event) => `event: operation\ndata: ${JSON.stringify(event)}\n\n`)
        .join(''),
    }),
  );
  await page.route(endpoint, (route) => {
    const seqs = new URL(route.request().url()).searchParams
      .getAll('seq')
      .map(Number);
    requests.push(seqs);
    return route.fulfill({
      json: { origins: seqs.includes(101) ? { '101': original } : {} },
    });
  });

  await page.goto('/#/events');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect.poll(() => requests.length).toBe(2);
  expect(requests.map((seqs) => seqs.length)).toEqual([50, 1]);
  expect(requests.flat().sort((a, b) => a - b)).toEqual(
    Array.from({ length: 51 }, (_, i) => i + 51),
  );

  const historical = timeline.locator('[data-event-row]').filter({
    has: page.getByRole('heading', {
      name: 'Removed deployment · Removed 101',
      exact: true,
    }),
  });
  const fallback = historical.getByRole('link', {
    name: 'View creation event',
  });
  await expect(fallback).toHaveAttribute('href', '#/events?origin=101');
  await expect(timeline.locator('[href="#/events?event=1"]')).toHaveCount(1);
  await expect(timeline.locator('[href="#/deployments/idle"]')).toHaveCount(1);
  await expect(
    timeline.getByRole('heading', { name: 'Created deployment · First title' }),
  ).toHaveCount(0);
  await fallback.click();
  await expect(page).toHaveURL(/#\/events\?origin=101$/);
  const focused = timeline.locator('[data-focused-event=true]');
  await expect(
    focused.getByRole('heading', { name: 'Created deployment · First title' }),
  ).toBeVisible();
  await expect(focused.locator('time').first()).toHaveAttribute(
    'datetime',
    new Date(creationTime * 1000).toISOString(),
  );
  await expect(focused.getByText('Done', { exact: true })).toBeVisible();
  await expect(focused).toBeFocused();
  await expect(focused).toBeInViewport();
  expect(requests.length).toBe(2);
  await page.goBack();
  await expect(
    timeline.getByRole('heading', { name: 'Created deployment · First title' }),
  ).toHaveCount(0);
  await page.goto('/#/events?type=system&origin=101');
  await page.reload();
  await expect(focused).toBeInViewport();
  expect(requests[2]).toEqual([101]);
});

test('opens a retained real creation absent from the stream and tolerates older servers on reload', async ({
  page,
}) => {
  let supported = true;
  const calls: string[][] = [];
  await page.route(endpoint, (route) => {
    const ids = new URL(route.request().url()).searchParams.getAll('seq');
    calls.push(ids);
    if (!supported)
      return route.fulfill({ status: 404, json: { detail: 'Not found' } });
    return route.fulfill({
      json: {
        origins: {
          '880': {
            seq: 19,
            ts: creationTime,
            deployment_id: 'recorded-pool',
            kind: 'deployment_created',
            data: { name: 'Recorded pool', resource: 'pool' },
          },
        },
      },
    });
  });

  await page.goto('/#/events?origin=880');
  const target = page.locator('[data-focused-event=true]');
  await expect(
    target.getByRole('heading', {
      name: 'Created runtime pool · Recorded pool',
    }),
  ).toBeVisible();
  await expect(target.locator('time').first()).toHaveAttribute(
    'datetime',
    new Date(creationTime * 1000).toISOString(),
  );
  expect(calls).toEqual([['880']]);
  supported = false;
  await page.reload();
  await expect(
    page.getByText('Creation history is unavailable.'),
  ).toBeVisible();
  await expect(target).toHaveCount(0);
  expect(calls).toEqual([['880'], ['880']]);
});
