import { expect, test } from './fixtures';

for (const width of [1440, 360]) {
  test(`request details use the right panel direction at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const now = Date.now() / 1000;
    const examples = [
      {
        id: 'r-complete',
        ts: now - 10,
        deployment_id: 'ready',
        data: {
          model_alias: 'fixture/main',
          latency: 2,
          ttft: 0.125,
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
          error: 'Engine stopped',
        },
      },
    ];
    await page.route('**/api/history/requests', (route) =>
      route.fulfill({ json: examples }),
    );
    await page.goto('/#/activity/requests');
    const table = page.getByRole('table', { name: 'Requests' });
    await expect(
      table.getByRole('cell', { name: '125 ms', exact: true }),
    ).toBeVisible();
    const range = page.getByRole('combobox', { name: 'Time range' });
    await range.selectOption('3600');
    await expect(
      table.getByRole('cell', { name: '1m 40s', exact: true }),
    ).toHaveCount(0);
    const model = page.getByRole('combobox', { name: 'Deployment / model' });
    await model.selectOption('idle');
    const outcome = page.getByRole('combobox', { name: 'Outcome' });
    await outcome.selectOption('cancelled');
    const open = page.getByRole('button', { name: 'View request r-cancelled' });
    await open.click();
    const panel = page.getByRole('dialog', { name: 'Request details' });
    await expect(panel).toHaveAttribute(
      'data-swipe-direction',
      width < 768 ? 'down' : 'right',
    );
    await expect(
      panel.getByText('The client cancelled this request before it finished.'),
    ).toBeVisible();
    await expect(
      panel.getByRole('region', { name: 'Request timing' }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(open).toBeFocused();
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await page
      .getByRole('searchbox', { name: 'Search requests' })
      .fill('r-complete');
    await expect(table.getByRole('row')).toHaveCount(2);
    await page.getByRole('button', { name: 'View request r-complete' }).click();
    await expect(panel.getByText('Before first token')).toBeVisible();
    await expect(panel.getByText('After first token')).toBeVisible();
    await expect(panel.getByText('1.88 s', { exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test('deployment requests use the same drawer without a deployment filter', async ({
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
            error: 'Engine stopped',
          },
        },
      ],
    });
  });
  await page.goto('/#/deployments/idle');
  await page.getByRole('button', { name: 'Requests', exact: true }).click();
  await expect(
    page.getByRole('combobox', { name: 'Deployment / model' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'View request scoped-error' }).click();
  const panel = page.getByRole('dialog', { name: 'Request details' });
  await expect(
    panel
      .getByRole('region', { name: 'Error details' })
      .getByText('Engine stopped'),
  ).toBeVisible();
  await expect(
    panel.getByRole('region', { name: 'Request timing' }),
  ).toHaveCount(0);
  expect(scoped).toBeGreaterThan(0);
});
