import { expect, test } from './fixtures';

for (const width of [1440, 360]) {
  test(`Events request filters and inspection work at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const now = Date.now() / 1000;
    await page.route('**/api/history/requests?*', (route) =>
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

    const complete = timeline.locator('[data-event-row]').filter({
      has: page.getByText('Complete', { exact: true }),
    });
    await expect(
      complete.getByText('fixture/main', { exact: true }),
    ).toHaveCount(1);
    await expect(complete.getByText('842')).toBeVisible();
    await expect(complete.getByText('(600 cached)')).toBeVisible();
    await expect(complete.getByText('42', { exact: true })).toBeVisible();
    for (const duration of ['470 ms', '336 ms', '806 ms'])
      await expect(
        complete.getByText(duration, { exact: false }),
      ).toBeVisible();
    await expect(complete.locator('time')).toHaveCount(1);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await complete.getByRole('link', { name: /Link to request event/ }).click();
    await expect(page).toHaveURL(/#\/events\?type=request&request=r-complete$/);
    const focused = timeline.locator('[data-focused-event=true]');
    await expect(focused).toBeInViewport();
    await expect(focused).toBeFocused();

    const outcome = timeline.getByRole('group', {
      name: 'Outcome',
      exact: true,
    });
    const cancelled = outcome.getByRole('button', {
      name: 'Cancelled',
      exact: true,
    });
    const failed = outcome.getByRole('button', { name: 'Failed or warning' });
    await cancelled.click();
    await expect(
      timeline.getByRole('heading', { name: 'Request · fixture/main' }),
    ).toHaveCount(0);
    await expect(
      timeline.getByText(
        'The client cancelled this request before it finished.',
      ),
    ).toBeVisible();
    await timeline.getByRole('link', { name: /Link to request event/ }).click();
    await expect(page).toHaveURL(
      /type=request&outcome=cancelled&request=r-cancelled$/,
    );
    await expect(focused.getByText('Cancelled', { exact: true })).toBeVisible();
    await failed.click();
    await expect(page).toHaveURL(/outcome=failed%2Ccancelled$/);
    await expect(failed).toHaveAttribute('aria-pressed', 'true');
    await expect(cancelled).toHaveAttribute('aria-pressed', 'true');
    await expect(timeline.getByText('Engine stopped')).toBeVisible();
    await page.reload();
    await expect(failed).toHaveAttribute('aria-pressed', 'true');
    await expect(cancelled).toHaveAttribute('aria-pressed', 'true');
    await filters.getByRole('button', { name: 'All', exact: true }).click();
    await expect(page).toHaveURL(/#\/events$/);
    await expect(failed).toHaveAttribute('aria-pressed', 'false');
    await expect(cancelled).toHaveAttribute('aria-pressed', 'false');
    await expect(
      filters.getByRole('button', { name: 'Requests', exact: true }),
    ).toHaveAttribute('aria-pressed', 'false');

    await page.goto('/#/activity/requests?request=r-old');
    await expect(focused.getByText('Engine stopped')).toBeVisible();
    await expect(focused.getByText('1m 40s')).toBeVisible();
    await page.reload();
    await expect(focused).toBeInViewport();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.goto('/#/activity/events?type=request&outcome=failed');
    await expect(
      filters.getByRole('button', { name: 'Requests', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(failed).toHaveAttribute('aria-pressed', 'true');
    await expect(cancelled).toHaveAttribute('aria-pressed', 'false');
    await expect(
      timeline.getByRole('heading', { name: 'Request · fixture/main' }),
    ).toHaveCount(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test('deployment Events includes only the selected deployment’s requests and recorded downloads', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  const now = Date.now() / 1000;
  fixture.registry.jobs = [
    {
      id: 'download-of-model',
      model_id: 'model',
      operation: 'download',
      filename: 'weights-Q4.gguf',
      name: 'Download example/repo · weights-Q4.gguf',
      state: 'SUCCEEDED',
      created_at: now - 30,
      revision: 1,
    },
    {
      id: 'unrelated-download',
      model_id: 'other',
      operation: 'download',
      filename: 'unrelated.gguf',
      name: 'Download example/repo · unrelated.gguf',
      state: 'SUCCEEDED',
      created_at: now - 30,
      revision: 1,
    },
  ];
  await page.route('**/api/history/requests?deployment_id=idle*', (route) =>
    route.fulfill({
      json: [
        {
          id: 'scoped-error',
          ts: now,
          deployment_id: 'idle',
          data: {
            model_alias: 'fixture/idle',
            latency: 0.042,
            prompt_tokens: 120,
            cached_prompt_tokens: 0,
            output_tokens: 0,
            error: 'Engine stopped',
          },
        },
        {
          id: 'other-request',
          ts: now - 1,
          deployment_id: 'ready',
          data: { error: 'Do not show the sibling error' },
        },
      ],
    }),
  );
  await page.goto('/#/deployments/idle/requests?request=scoped-error');
  await expect(page).toHaveURL(
    /#\/deployments\/idle\/events\?request=scoped-error$/,
  );
  const timeline = page.getByRole('region', { name: 'Deployment events' });
  const filters = timeline.getByRole('group', { name: 'Activity type' });
  await expect(filters.getByRole('button')).toHaveText([
    'All',
    'Requests',
    'Downloads',
    'Deployments',
  ]);
  await expect(filters.getByRole('button', { name: 'Engines' })).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Requests', exact: true }),
  ).toHaveCount(1);
  const card = timeline.locator('[data-focused-event=true]');
  await expect(
    card.getByRole('heading', { name: 'Inference request', exact: true }),
  ).toBeVisible();
  await expect(card.getByText('fixture/idle')).toHaveCount(0);
  await expect(card.getByText('120 (0 cached)', { exact: true })).toBeVisible();
  await expect(card.getByText('Engine stopped')).toBeVisible();
  await expect(
    card.getByRole('link', { name: /Link to request event at/ }),
  ).toHaveAttribute('href', '#/deployments/idle/events?request=scoped-error');
  await expect(timeline.getByText('Do not show the sibling error')).toHaveCount(
    0,
  );
  await expect(
    timeline.getByText('weights-Q4.gguf', { exact: true }),
  ).toBeVisible();
  await expect(
    timeline.getByText('unrelated.gguf', { exact: true }),
  ).toHaveCount(0);
  const requests = filters.getByRole('button', { name: 'Requests' });
  const downloads = filters.getByRole('button', { name: 'Downloads' });
  await requests.click();
  await downloads.click();
  await expect(page).toHaveURL(
    /deployments\/idle\/events\?type=request%2Cdownload$/,
  );
  await expect(requests).toHaveAttribute('aria-pressed', 'true');
  await expect(downloads).toHaveAttribute('aria-pressed', 'true');
  await expect(timeline.getByText('Engine stopped')).toBeVisible();
  await expect(
    timeline.getByText('weights-Q4.gguf', { exact: true }),
  ).toBeVisible();
  await requests.click();
  await expect(timeline.getByText('Engine stopped')).toHaveCount(0);
  await expect(
    timeline.getByText('weights-Q4.gguf', { exact: true }),
  ).toBeVisible();
  await downloads.click();
  await expect(filters.getByRole('button', { name: 'All' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('deployment activity shares event cards and distinguishes ready and stopped', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  const ts = Date.now() / 1000;
  await page.route('**/api/events/stream?*', (route) =>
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
          seq: 4,
          ts: ts + 1,
          kind: 'state',
          deployment_id: 'idle',
          data: { operation_id: 'scoped-stop', to: 'STOPPED' },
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
  await expect(page).toHaveURL(/#\/deployments\/idle\/events$/);
  const timeline = page.getByRole('region', { name: 'Deployment events' });
  await expect(timeline.locator('[data-event-row=card]')).toHaveCount(2);
  await expect(
    timeline.locator('xpath=ancestor::*[@data-slot="card"]'),
  ).toHaveCount(0);
  const readyStep = timeline
    .getByRole('listitem')
    .filter({ has: page.getByText('Ready', { exact: true }) })
    .locator('[data-step-tone=ready]');
  const stoppedStep = timeline.locator('[data-step-tone=stopped]');
  await expect(readyStep).toHaveCount(1);
  await expect(stoppedStep).toHaveCount(1);
  await expect(timeline.locator('[data-step-tone=intermediate]')).toHaveCount(
    1,
  );
  const backgrounds = await timeline
    .locator('[data-step-tone]')
    .evaluateAll((dots) =>
      dots.map((dot) => getComputedStyle(dot).backgroundColor),
    );
  expect(new Set(backgrounds).size).toBe(3);
  await expect(timeline.locator('[data-event-status=stopped]')).toHaveText(
    'Stopped',
  );
  await expect(
    timeline
      .getByRole('link', { name: 'Logs', exact: true })
      .filter({ has: page.locator('svg') })
      .first(),
  ).toBeVisible();
  await expect(
    timeline.locator(
      'a[href="#/deployments/idle/logs?member=idle&run=scoped-run"]',
    ),
  ).toHaveCount(1);
});
