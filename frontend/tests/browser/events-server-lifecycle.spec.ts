import { expect, test } from './fixtures';

for (const width of [360, 1440]) {
  test(`server lifecycle distinguishes a restart, an unexpected stop, and a first start at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const now = new Date().setHours(12, 5, 0, 0) / 1000;
    const history = [
      { seq: 1, ts: now - 126, data: { state: 'ready' } },
      { seq: 2, ts: now - 94, data: { state: 'ready', lifecycle_version: 1 } },
      {
        seq: 3,
        ts: now - 46,
        data: { state: 'stopped', lifecycle_version: 1, operation_id: 'clean' },
      },
      {
        seq: 4,
        ts: now - 31,
        data: { state: 'ready', lifecycle_version: 1, operation_id: 'clean' },
      },
      {
        seq: 5,
        ts: now - 19,
        data: {
          state: 'ready',
          lifecycle_version: 1,
          operation_id: 'unexpected',
          unexpected_stop: true,
        },
      },
      {
        seq: 6,
        ts: now - 4,
        data: {
          state: 'stopped',
          lifecycle_version: 1,
          operation_id: 'pending',
        },
      },
    ].map((event) => ({ ...event, kind: 'daemon' }));
    await page.route('**/api/events/stream?*', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: history
          .map(
            (event) => `event: operation\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(''),
      }),
    );

    await page.goto('/#/events?type=system');
    const timeline = page.getByRole('region', { name: 'Activity timeline' });
    const rows = timeline.locator('[data-event-row]');
    const restarts = rows.filter({
      has: page.getByRole('heading', { name: 'Server restart', exact: true }),
    });
    await expect(restarts).toHaveCount(2);
    const unexpected = restarts.filter({ hasText: 'Stopped unexpectedly' });
    const clean = restarts.filter({ hasNotText: 'Stopped unexpectedly' });
    const steps = (row: typeof clean) =>
      row.getByRole('list', { name: 'Observed steps' }).getByRole('listitem');
    const dateTime = (seconds: number) =>
      new Date(seconds * 1000).toISOString();
    await expect(steps(clean)).toHaveCount(2);
    await expect(steps(clean).nth(0)).toContainText('Stopped');
    await expect(steps(clean).nth(0).locator('time')).toHaveAttribute(
      'datetime',
      dateTime(now - 46),
    );
    await expect(steps(clean).nth(1)).toContainText('Started');
    await expect(steps(clean).nth(1).locator('time')).toHaveAttribute(
      'datetime',
      dateTime(now - 31),
    );
    await expect(steps(unexpected)).toHaveCount(1);
    await expect(steps(unexpected).first()).toContainText('Started');
    await expect(steps(unexpected).first().locator('time')).toHaveAttribute(
      'datetime',
      dateTime(now - 19),
    );
    await expect(
      unexpected.locator('..').locator('[data-event-icon="warning"]'),
    ).toBeVisible();
    await expect(
      timeline.getByRole('heading', { name: 'Server stopped', exact: true }),
    ).toHaveCount(1);
    await expect(
      timeline.getByRole('heading', { name: 'Server started', exact: true }),
    ).toHaveCount(1);
    await expect(
      timeline.getByRole('heading', { name: 'Menagerie started', exact: true }),
    ).toHaveCount(1);
    await expect(timeline.getByText('Stopped unexpectedly')).toHaveCount(1);
    await timeline
      .getByRole('group', { name: 'Outcome', exact: true })
      .getByRole('button', { name: 'Failed or warning' })
      .click();
    await expect(restarts).toHaveCount(1);
    await expect(timeline.getByText('Stopped unexpectedly')).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}
