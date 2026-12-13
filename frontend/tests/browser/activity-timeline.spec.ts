import { expect, test } from './fixtures';

test('grouped activity keeps task details and filters usable on a narrow screen', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 860 });
  const ts = new Date().setHours(12, 0, 0, 0) / 1000;
  const failedTitle =
    'Download a long fixture/model name that wraps on narrow screens';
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
      name: failedTitle,
      operation: 'download',
      repo: 'fixture/model',
      state: 'FAILED',
      error: 'Transfer interrupted',
      created_at: ts - 3 * 60 * 60,
    },
  ];
  await page.route('**/api/events/stream?*', async (route) => {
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
  await page.goto('/#/events');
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
  await expect(
    timeline.getByRole('button', { name: 'Clear filters' }),
  ).toHaveCount(0);

  const allActivity = timeline.getByRole('button', {
    name: 'All',
    exact: true,
  });
  const allPill = timeline.getByRole('group', { name: 'All activity' });
  await expect(allPill).toHaveCSS('border-radius', '999px');
  await expect(allActivity.locator('.lucide-list-filter')).toBeVisible();
  await expect(allActivity).toHaveAttribute('aria-pressed', 'true');
  const operationsPill = timeline.getByRole('group', { name: 'Operations' });
  const allBounds = (await allPill.boundingBox())!;
  const operationBounds = (await operationsPill.boundingBox())!;
  expect(allBounds.y).toBeCloseTo(operationBounds.y);
  expect(allBounds.x).toBeLessThan(operationBounds.x);
  const outcome = timeline.getByRole('group', { name: 'Outcome', exact: true });
  await outcome.getByRole('button', { name: 'Failed or warning' }).click();
  await expect(allActivity).toHaveAttribute('aria-pressed', 'false');
  await expect(
    timeline.getByRole('heading', { name: failedTitle }),
  ).toBeVisible();
  await expect(
    today.getByRole('heading', { name: 'Install Prism fixture' }),
  ).toHaveCount(0);
  await allActivity.click();
  await expect(allActivity).toHaveAttribute('aria-pressed', 'true');
  await expect(
    outcome.getByRole('button', { name: 'Failed or warning' }),
  ).toHaveAttribute('aria-pressed', 'false');
  await timeline
    .getByRole('button', { name: 'Deployments', exact: true })
    .click();
  await expect(
    today.getByRole('heading', { name: 'Menagerie started' }),
  ).toHaveCount(0);
  await timeline.getByRole('button', { name: 'All', exact: true }).click();
  const startup = today
    .getByRole('listitem')
    .filter({ has: page.getByRole('heading', { name: 'Menagerie started' }) });
  await expect(startup.getByRole('button')).toHaveCount(0);
  const steps = timeline.getByRole('list', { name: 'Observed steps' });
  await expect(steps).toBeVisible();
  await expect(steps.locator('xpath=ancestor::details')).toHaveCount(0);
  await expect(timeline.getByText(/Operation history/)).toHaveCount(0);
  await expect(steps.getByRole('listitem')).toHaveCount(2);
  await expect(steps.getByText('Ready', { exact: true })).toBeVisible();
  const [starting, ready] = await steps.getByRole('listitem').all();
  const times = steps.locator('time');
  await expect(times.nth(0)).toBeVisible();
  await expect(times.nth(1)).toBeVisible();
  await expect(times.nth(0)).toHaveAttribute(
    'datetime',
    new Date((ts - 25) * 1000).toISOString(),
  );
  await expect(times.nth(1)).toHaveAttribute(
    'datetime',
    new Date((ts - 20) * 1000).toISOString(),
  );
  expect(await times.nth(0).textContent()).not.toBe(
    await times.nth(1).textContent(),
  );
  expect((await ready.boundingBox())!.y).toBeGreaterThan(
    (await starting.boundingBox())!.y,
  );
  const completed = steps.locator('xpath=ancestor::*[@data-event-row]');
  const failed = today
    .locator('[data-event-row]')
    .filter({ hasText: failedTitle });
  const titleBox = (await failed.getByRole('heading').boundingBox())!;
  const failedTime = failed.locator('time').first();
  const timeBox = (await failedTime.boundingBox())!;
  expect(titleBox.height).toBeGreaterThan(24);
  expect(timeBox.y).toBeLessThan(titleBox.y + 14);
  expect(titleBox.x + titleBox.width).toBeLessThan(timeBox.x);
  await expect(completed.getByRole('heading')).toContainText('Load deployment');
  await expect(completed.locator('[data-event-subject]')).toBeVisible();
  const headerTime = completed.locator('time').first();
  const chip = completed
    .locator('[data-event-status=success]')
    .getByText('Ready', { exact: true });
  const right = async (locator: typeof headerTime) => {
    const { x, width } = (await locator.boundingBox())!;
    return x + width;
  };
  expect(await right(chip)).toBeLessThan((await headerTime.boundingBox())!.x);
  const failedChip = failed.getByText('Needs attention', { exact: true });
  expect(
    Math.abs((await right(chip)) - (await right(failedChip))),
  ).toBeLessThan(1);
  expect((await failedTime.boundingBox())!.width).toBe(
    (await headerTime.boundingBox())!.width,
  );
  expect(
    Math.abs(
      (await right(headerTime)) - (await right(failed.locator('time').first())),
    ),
  ).toBeLessThan(1);
  expect(
    Math.abs((await right(headerTime)) - (await right(times.nth(0)))),
  ).toBeLessThan(1);
  for (const label of ['Deployment', 'Logs']) {
    const action = timeline.getByRole('link', { name: label, exact: true });
    await expect(action).toHaveAttribute('title', label);
    await expect(action.locator('svg')).toBeVisible();
  }
  const logsAction = completed.getByRole('link', { name: 'Logs', exact: true });
  expect(
    Math.abs((await right(logsAction)) - (await right(headerTime))),
  ).toBeLessThan(1);
  expect((await logsAction.boundingBox())!.y).toBeGreaterThan(
    (await ready.boundingBox())!.y,
  );
  await expect(
    timeline.getByRole('button', { name: /show steps|hide steps/i }),
  ).toHaveCount(0);
  await page.goto('/#/overview');
  await page.goto('/#/events');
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
  await page.goto('/#/events');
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

test('Overview and Events share request rows, and filters hide runs of events without disclosure', async ({
  page,
  fixture,
}) => {
  const ts = new Date().setHours(12, 0, 0, 0) / 1000;
  fixture.registry.jobs = [
    {
      id: 'latest',
      name: 'Download latest',
      operation: 'download',
      state: 'RUNNING',
      created_at: ts + 2,
      revision: 1,
    },
    {
      id: 'middle',
      name: 'Download middle',
      operation: 'download',
      state: 'SUCCEEDED',
      created_at: ts - 4,
      revision: 1,
    },
    {
      id: 'hidden-install',
      name: 'Install hidden engine',
      operation: 'engine-install',
      state: 'SUCCEEDED',
      created_at: ts - 6,
      revision: 1,
    },
    {
      id: 'older',
      name: 'Download older',
      operation: 'download',
      state: 'CANCELLED',
      created_at: ts - 8,
      revision: 1,
    },
  ];
  const request = {
    id: 'target-request',
    ts,
    deployment_id: 'ready',
    data: { model_alias: 'fixture/example', latency: 0.48 },
  };
  const request2 = {
    ...request,
    id: 'second-request',
    ts: ts - 2,
    data: { model_alias: 'fixture/failure', error: 'Runtime stopped' },
  };
  const limits: (string | null)[] = [];
  await page.route(/\/api\/history\/requests(?:\?|$)/, (route) => {
    limits.push(new URL(route.request().url()).searchParams.get('limit'));
    return route.fulfill({ json: [request, request2] });
  });
  await page.route('**/api/events/stream?*', (route) =>
    route.fulfill({ contentType: 'text/event-stream', body: '' }),
  );
  await page.goto('/#/overview');
  const overview = page.getByRole('region', { name: 'Recent activity' });
  await expect(
    overview.getByRole('heading', { name: 'Request · fixture/example' }),
  ).toBeVisible();
  await expect(overview.getByText('Total time: 480 ms')).toBeVisible();
  expect(limits).toContain('4');
  await page.getByRole('link', { name: 'View all' }).click();
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect(timeline.getByText('Total time: 480 ms')).toBeVisible();
  await expect(timeline.getByText('Filtered events omitted')).toHaveCount(0);
  const today = timeline.getByRole('region', { name: 'Today', exact: true });
  const type = timeline.getByRole('group', { name: 'Activity type' });
  await type.getByRole('button', { name: 'Downloads' }).click();
  await expect(page).toHaveURL(/events\?type=download$/);
  await expect(today.getByText('Filtered events omitted')).toHaveCount(2);
  await expect(timeline.getByText('Install hidden engine')).toHaveCount(0);
  await expect(timeline.getByText('Runtime stopped')).toHaveCount(0);
  await expect(
    timeline.getByRole('heading', { name: /Download (latest|middle|older)/ }),
  ).toHaveText(['Download latest', 'Download middle', 'Download older']);
  await page.reload();
  await expect(today.getByText('Filtered events omitted')).toHaveCount(2);
  const requests = type.getByRole('button', { name: 'Requests' });
  const downloads = type.getByRole('button', { name: 'Downloads' });
  await requests.click();
  await expect(page).toHaveURL(/events\?type=request%2Cdownload$/);
  await expect(requests).toHaveAttribute('aria-pressed', 'true');
  await expect(downloads).toHaveAttribute('aria-pressed', 'true');
  await expect(type.getByRole('group', { name: 'Operations' })).toHaveCSS(
    'border-radius',
    '999px',
  );
  await expect(requests).toHaveCSS(
    'border-inline-end-color',
    'rgba(0, 0, 0, 0)',
  );
  await expect(downloads).toHaveCSS(
    'border-inline-start-color',
    'rgba(0, 0, 0, 0)',
  );
  const exterior = await requests.evaluate((el) => {
    const css = getComputedStyle(el);
    return [css.borderBlockStartColor, css.borderInlineStartColor];
  });
  const neighboringEdge = await downloads.evaluate(
    (el) => getComputedStyle(el).borderBlockStartColor,
  );
  expect(exterior[0]).toBe(exterior[1]);
  expect(exterior[0]).not.toBe(neighboringEdge);
  await expect(requests).toHaveCSS('border-inline-end-width', '0px');
  await expect(downloads).toHaveCSS('border-inline-start-width', '0px');
  expect(
    await downloads.evaluate((el) => getComputedStyle(el, '::before').content),
  ).toBe('none');
  expect(
    await requests.evaluate((el) => getComputedStyle(el, '::after').content),
  ).toBe('none');
  expect(
    await downloads.evaluate(
      (el) => getComputedStyle(el, '::after').backgroundColor,
    ),
  ).toBe(neighboringEdge);
  const left = (await requests.boundingBox())!;
  const right = (await downloads.boundingBox())!;
  expect(left.x + left.width).toBeCloseTo(right.x);
  await page.setViewportSize({ width: 320, height: 844 });
  const positions = await type
    .getByRole('group', { name: /Operations|Resources/ })
    .evaluateAll((groups) =>
      groups.map((group) => ({
        y: group.getBoundingClientRect().y,
        rows: new Set(
          Array.from(
            group.children,
            (child) => child.getBoundingClientRect().y,
          ),
        ).size,
        noOverflow: group.scrollWidth <= group.clientWidth,
      })),
    );
  expect(positions).toHaveLength(2);
  expect(positions[0].y).toBeLessThan(positions[1].y);
  expect(
    positions.every(({ rows, noOverflow }) => rows === 1 && noOverflow),
  ).toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(requests.locator('[data-filter-icon=request]')).toHaveClass(
    /lucide-message-square/,
  );
  await expect(downloads.locator('[data-filter-icon=download]')).toHaveClass(
    /lucide-download/,
  );
  for (const [button, kind] of [
    [requests, 'request'],
    [downloads, 'download'],
  ] as const) {
    const railIcon = timeline.locator(`[data-event-icon="${kind}"]`).first();
    await expect
      .poll(() =>
        button.evaluate((el) => {
          const style = getComputedStyle(el);
          return [style.color, style.backgroundColor];
        }),
      )
      .toEqual(
        await railIcon.evaluate((el) => [
          getComputedStyle(el).color,
          getComputedStyle(el, '::after').backgroundColor,
        ]),
      );
  }
  await expect(
    timeline.getByRole('heading', { name: 'Download latest' }),
  ).toBeVisible();
  await expect(
    timeline.getByRole('heading', { name: 'Request · fixture/example' }),
  ).toBeVisible();
  await page.reload();
  await expect(requests).toHaveAttribute('aria-pressed', 'true');
  await expect(downloads).toHaveAttribute('aria-pressed', 'true');
  await downloads.click();
  await expect(downloads).toHaveAttribute('aria-pressed', 'false');
  await expect(requests).toHaveAttribute('aria-pressed', 'true');
  await expect(today.getByText('Filtered events omitted')).toHaveCount(1);
  const row = timeline.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'Request · fixture/example' }),
  });
  await expect(row.getByRole('heading')).toContainText('Inference request');
  await expect(row.locator('[data-event-subject]')).toHaveText(
    'fixture/example',
  );
  await row.getByRole('link', { name: /Link to request event/ }).click();
  await expect(page).toHaveURL(/events\?type=request&request=target-request$/);
  const focused = timeline.locator('[data-focused-event=true]');
  await expect(focused.getByText('fixture/example')).toBeVisible();
  await expect(focused.getByText('fixture/failure')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('filtered timeline keeps empty days and the leading gap before a match', async ({
  page,
  fixture,
}) => {
  const dayAtNoon = (daysAgo: number) => {
    const day = new Date();
    day.setDate(day.getDate() - daysAgo);
    day.setHours(12, 0, 0, 0);
    return day.getTime() / 1000;
  };
  const job = (id: string, operation: string, created_at: number) => ({
    id,
    name: id,
    operation,
    created_at,
    state: 'SUCCEEDED',
    revision: 1,
  });
  fixture.registry.jobs = [
    job('Hidden today 1', 'engine-install', dayAtNoon(0)),
    job('Hidden today 2', 'engine-install', dayAtNoon(0) - 60),
    job('Hidden yesterday', 'engine-install', dayAtNoon(1)),
    job('Hidden before first match', 'engine-install', dayAtNoon(2)),
    job('Download match', 'download', dayAtNoon(2) - 60),
    job('Hidden after all matches', 'engine-install', dayAtNoon(3)),
  ];

  await page.goto('/#/events?type=download');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect(
    timeline.getByRole('heading', { name: 'Download match' }),
  ).toBeVisible();
  for (const day of ['Today', 'Yesterday']) {
    const section = timeline.getByRole('region', { name: day, exact: true });
    await expect(
      section.getByRole('heading', { name: day, exact: true }),
    ).toBeVisible();
    await expect(section.getByRole('listitem')).toHaveCount(1);
    await expect(section.getByText('Filtered events omitted')).toHaveCount(1);
    await expect(section.locator('time')).toHaveCount(0);
  }
  const matchingDay = timeline.getByRole('region').filter({
    has: page.getByRole('heading', { name: 'Download match' }),
  });
  await expect(matchingDay.getByRole('listitem').first()).toHaveText(
    'Filtered events omitted',
  );
  await expect(timeline.getByText('Filtered events omitted')).toHaveCount(4);
  await expect(
    timeline.getByText(
      /Hidden today|Hidden yesterday|Hidden before|Hidden after/,
    ),
  ).toHaveCount(0);

  await timeline.getByRole('button', { name: 'Requests', exact: true }).click();
  await timeline
    .getByRole('button', { name: 'Downloads', exact: true })
    .click();
  await expect(
    timeline.getByText('No activity matches these filters.'),
  ).toBeVisible();
  await expect(timeline.getByText('Filtered events omitted')).toHaveCount(4);
  await timeline.getByRole('button', { name: 'All', exact: true }).click();
  await expect(timeline.getByText('Filtered events omitted')).toHaveCount(0);
});
