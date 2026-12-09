import { expect, test } from './fixtures';

for (const width of [1440, 360]) {
  test(`request timings and outcome stay inline at ${width}px`, async ({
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
    const table = page.getByRole('table', { name: 'Requests' });
    const row = table.getByRole('row').filter({ hasText: 'Complete' });
    await expect(row.getByText('fixture/main')).toBeVisible();
    await expect(
      row.getByRole('cell', { name: /^(Prompt tokens )?842 \(600 cached\)$/ }),
    ).toBeVisible();
    await expect(
      row.getByRole('cell', { name: /^(Output tokens )?42$/ }),
    ).toBeVisible();
    await expect(
      row.getByRole('cell', {
        name: /Before first token: 470 ms.*After first token: 336 ms/,
      }),
    ).toBeVisible();
    await expect(
      row.getByRole('cell', { name: /Total time: 806 ms/ }),
    ).toBeVisible();
    await expect(
      table.getByRole('cell', { name: /^(Prompt tokens )?20$/ }),
    ).toBeVisible();
    await expect(row.getByText('r-complete')).toHaveCount(0);
    await expect(row.getByText('Details')).toHaveCount(0);
    if (width < 768) {
      const time = await row.getByRole('cell').nth(0).boundingBox();
      const badge = await row.getByText('Complete').boundingBox();
      const model = await row.getByText('fixture/main').boundingBox();
      expect(time && badge && model).toBeTruthy();
      expect(badge!.x).toBeGreaterThan(time!.x);
      expect(badge!.y).toBeLessThan(model!.y);
      await page.getByLabel('Sort by').selectOption('latency:desc');
      await expect(table.getByRole('row').first()).toContainText('Failed');
    }
    await page
      .getByRole('combobox', { name: 'Time range' })
      .selectOption('3600');
    await expect(
      table.getByRole('cell', { name: /Total time: 1m 40s/ }),
    ).toHaveCount(0);
    await page
      .getByRole('combobox', { name: 'Deployment / model' })
      .selectOption('idle');
    await page
      .getByRole('combobox', { name: 'Outcome' })
      .selectOption('cancelled');
    const details = table.getByText('Details', { exact: true });
    await details.click();
    await expect(
      table.getByText('The client cancelled this request before it finished.'),
    ).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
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
