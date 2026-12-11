import { expect, test } from './fixtures';

for (const width of [1440, 360]) {
  test(`Events request filters and inspection work at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const now = Date.now() / 1000;
    await page.route('**/api/history/requests', (route) =>
      route.fulfill({
        json: [
          {
            id: 'r-complete',
            ts: now - 10,
            deployment_id: 'ready',
            data: {
              model_alias: 'fixture/main',
              latency: 0.806,
              ttft: 0.47,
              prompt_tokens: 842,
              cached_prompt_tokens: 600,
              output_tokens: 42,
            },
          },
          {
            id: 'r-cancelled',
            ts: now - 100,
            deployment_id: 'idle',
            data: {
              model_alias: 'fixture/side',
              latency: 0.031,
              ttft: null,
              error: 'client_cancelled',
            },
          },
          {
            id: 'r-old',
            ts: now - 90000,
            deployment_id: 'ready',
            data: {
              model_alias: 'fixture/main',
              latency: 100,
              prompt_tokens: 20,
              error: 'Engine stopped',
            },
          },
        ],
      }),
    );
    await page.goto('/#/activity/requests');
    const timeline = page.getByRole('region', { name: 'Activity timeline' });
    const filters = timeline.getByRole('group', { name: 'Activity type' });
    await expect(
      page.getByRole('heading', { name: 'Events', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Events', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Requests', exact: true }),
    ).toHaveCount(1);
    await expect(
      filters.getByRole('button', { name: 'Requests', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('table', { name: 'Requests' })).toHaveCount(0);
    await expect(
      timeline.getByRole('heading', { name: 'Request · fixture/main' }),
    ).toHaveCount(2);

    const first = timeline
      .getByRole('link', { name: 'Request details' })
      .first();
    await first.click();
    await expect(page).toHaveURL(/#\/events\?type=request&request=r-complete$/);
    const inspection = page.getByRole('dialog', { name: 'Request details' });
    await expect(inspection.getByText('fixture/main')).toBeVisible();
    await expect(inspection.getByText('842')).toBeVisible();
    await expect(inspection.getByText('(600 cached)')).toBeVisible();
    await expect(inspection.getByText('42', { exact: true })).toBeVisible();
    for (const duration of ['470 ms', '336 ms', '806 ms'])
      await expect(
        inspection.getByText(duration, { exact: false }),
      ).toBeVisible();
    await expect(inspection).toHaveAttribute(
      'data-side',
      width < 768 ? 'bottom' : 'right',
    );
    await page.keyboard.press('Escape');
    await expect(inspection).toHaveCount(0);
    await expect(page).toHaveURL(/#\/events\?type=request$/);

    await timeline
      .getByRole('combobox', { name: 'Outcome' })
      .selectOption('cancelled');
    await expect(
      timeline.getByRole('heading', { name: 'Request · fixture/main' }),
    ).toHaveCount(0);
    await timeline.getByRole('link', { name: 'Request details' }).click();
    await expect(page).toHaveURL(
      /type=request&outcome=cancelled&request=r-cancelled$/,
    );
    await expect(
      inspection.getByText(
        'The client cancelled this request before it finished.',
      ),
    ).toBeVisible();
    await inspection
      .getByRole('button', { name: 'Close', exact: true })
      .click();
    await expect(page).toHaveURL(/type=request&outcome=cancelled$/);

    await page.goto('/#/activity/requests?request=r-old');
    await expect(inspection.getByText('Engine stopped')).toBeVisible();
    await expect(inspection.getByText('1m 40s')).toBeVisible();
    await page.goto('/#/activity/events?type=request&outcome=failed');
    await expect(
      filters.getByRole('button', { name: 'Requests', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(
      timeline.getByRole('combobox', { name: 'Outcome' }),
    ).toHaveValue('failed');
    await expect(
      timeline.getByRole('heading', { name: 'Request · fixture/main' }),
    ).toHaveCount(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test('deployment requests omit the redundant model field', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  let scoped = 0;
  await page.route('**/api/history/requests?deployment_id=idle', (route) => {
    scoped++;
    return route.fulfill({
      json: [
        {
          id: 'scoped-error',
          ts: Date.now() / 1000,
          deployment_id: 'idle',
          data: {
            model_alias: 'fixture/idle',
            ttft: null,
            latency: 0.042,
            prompt_tokens: 120,
            cached_prompt_tokens: 0,
            output_tokens: 0,
            error: 'Engine stopped',
          },
        },
      ],
    });
  });
  await page.goto('/#/deployments/idle');
  await page.getByRole('button', { name: 'Requests', exact: true }).click();
  const table = page.getByRole('table', { name: 'Requests' });
  await expect(
    page.getByRole('combobox', { name: 'Deployment / model' }),
  ).toHaveCount(0);
  await expect(table.getByRole('columnheader', { name: 'Model' })).toHaveCount(
    0,
  );
  await expect(table.getByText('fixture/idle')).toHaveCount(0);
  await expect(
    table.getByRole('cell', { name: '0', exact: true }),
  ).toBeVisible();
  await expect(
    table.getByRole('cell', { name: '120 (0 cached)', exact: true }),
  ).toBeVisible();
  await table.getByText('Details', { exact: true }).click();
  await expect(table.getByText('Engine stopped')).toBeVisible();
  expect(scoped).toBeGreaterThan(0);
});

test('deployment activity has flat rows and keeps its operation history and log link', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  const ts = Date.now() / 1000;
  await page.route('**/api/events/stream', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: [
        {
          seq: 1,
          ts,
          kind: 'state',
          deployment_id: 'idle',
          data: {
            operation_id: 'scoped-start',
            to: 'STARTING',
            session_id: 'scoped-run',
          },
        },
        {
          seq: 2,
          ts,
          kind: 'state',
          deployment_id: 'idle',
          data: {
            operation_id: 'scoped-start',
            to: 'READY',
            session_id: 'scoped-run',
          },
        },
        {
          seq: 3,
          ts,
          kind: 'state',
          deployment_id: 'ready',
          data: { operation_id: 'other-deployment', to: 'FAILED' },
        },
      ]
        .map((event) => `event: operation\ndata: ${JSON.stringify(event)}\n\n`)
        .join(''),
    }),
  );
  await page.goto('/#/deployments/idle/activity');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect(timeline.locator('[data-event-row=flat]')).toHaveCount(1);
  await expect(timeline.locator('[data-event-row=card]')).toHaveCount(0);
  await expect(
    timeline.locator('xpath=ancestor::*[@data-slot="card"]'),
  ).toHaveCount(0);
  await timeline.getByText('Operation history · 2 steps').click();
  await expect(
    timeline.getByRole('list', { name: 'Observed steps' }),
  ).toContainText('Starting');
  await expect(
    timeline.getByRole('list', { name: 'Observed steps' }),
  ).toContainText('Ready');
  await expect(
    timeline.getByRole('link', { name: 'Logs', exact: true }),
  ).toHaveAttribute(
    'href',
    '#/deployments/idle/logs?member=idle&run=scoped-run',
  );
});
