import { test, expect } from './fixtures';

test('failed background reads retain the last good screen and retry automatically', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/models');
  const original = fixture.registry.models[0].name;
  await expect(
    page.getByRole('heading', { name: original, exact: true }),
  ).toBeVisible();

  let requests = 0;
  await page.route('**/api/registry/models', (route) => {
    requests++;
    if (requests === 1)
      return route.fulfill({
        status: 503,
        json: { error: 'temporary test disconnect' },
      });
    return route.fallback();
  });
  const failed = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/registry/models') &&
      response.status() === 503,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await failed;
  await expect(
    page.getByRole('heading', { name: original, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  fixture.registry.models[0].name = 'Updated automatically';
  await expect(
    page.getByRole('heading', { name: 'Updated automatically', exact: true }),
  ).toBeVisible({ timeout: 3000 });
  expect(requests).toBeGreaterThanOrEqual(2);
});

test('returning to a tab refreshes immediately instead of waiting for the poll', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/models');
  await expect(
    page.getByRole('heading', {
      name: fixture.registry.models[0].name,
      exact: true,
    }),
  ).toBeVisible();
  fixture.registry.models[0].name = 'Updated on return';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(
    page.getByRole('heading', { name: 'Updated on return', exact: true }),
  ).toBeVisible({ timeout: 3000 });
});
