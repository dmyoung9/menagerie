import { expect, test } from './fixtures';

test('Events fetches older history near the end, retaining rows and stopping at the final page', async ({
  page,
}) => {
  const ts = new Date().setHours(12, 0, 0, 0) / 1000;
  const cursors: Array<string | null> = [];
  const older = {
    id: 'retained-request',
    ts: ts - 150,
    deployment_id: 'ready',
    data: { model_alias: 'archived-model' },
  };
  await page.route('**/api/events/history*', async (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('before');
    cursors.push(cursor);
    await route.fulfill({
      json: cursor
        ? {
            events: [],
            requests: [older],
            next: null,
            through: null,
          }
        : {
            events: [],
            requests: Array.from({ length: 60 }, (_, index) => ({
              id: 'history-' + index,
              ts: ts - index,
              deployment_id: 'ready',
              data: { model_alias: 'model-' + index },
            })),
            next: 'retained-boundary',
            through: ts - 59,
          },
    });
  });
  await page.goto('/#/events');
  const history = page.locator('[data-make-room="timeline"]');
  await expect(
    history.getByRole('heading', { name: /model-0$/ }),
  ).toBeVisible();
  expect(cursors).toEqual([null]);
  await expect(
    history.getByRole('heading', { name: /archived-model/ }),
  ).toHaveCount(0);
  const sentinel = page.locator('[data-infinite-footer="older activity"]');
  await sentinel.scrollIntoViewIfNeeded(); // render the remaining rows in the first batch
  await expect(
    history.getByRole('heading', { name: /model-59$/ }),
  ).toBeAttached();
  await sentinel.scrollIntoViewIfNeeded(); // fetch the second page
  await expect(
    history.getByRole('heading', { name: /archived-model/ }),
  ).toBeAttached();
  await expect(history.getByRole('heading', { name: /model-0$/ })).toHaveCount(
    1,
  );
  await expect(sentinel).toHaveCount(0);
  expect(cursors).toEqual([null, 'retained-boundary']);
  await expect(
    page.getByRole('button', { name: 'Show more activity' }),
  ).toHaveCount(0);
});

test('Discover retains cards on a paging error and retries just the next batch', async ({
  page,
}) => {
  let attempts = 0;
  await page.route('**/api/catalog/hf?*', async (route) => {
    const offset = new URL(route.request().url()).searchParams.get('offset');
    if (offset === '0') {
      await route.fulfill({
        json: Array.from({ length: 25 }, (_, i) => ({
          id: 'fixture/model-' + i,
        })),
      });
    } else if (++attempts === 1) {
      await route.fulfill({ status: 503, json: { detail: 'Unavailable' } });
    } else {
      await route.fulfill({
        json: [{ id: 'fixture/model-23' }, { id: 'fixture/older' }],
      });
    }
  });
  await page.goto('/#/models/discover');
  const cards = page.locator('[data-model-card]');
  await expect(cards).toHaveCount(24);
  expect(attempts).toBe(0);
  await page
    .locator('[data-infinite-footer="more models"]')
    .scrollIntoViewIfNeeded();
  const retry = page.getByRole('button', { name: 'Retry more models' });
  await expect(retry).toBeVisible();
  await expect(cards).toHaveCount(24);
  await retry.click();
  await expect(cards).toHaveCount(25);
  await expect(
    page.getByRole('link', { name: 'Open fixture/older' }),
  ).toBeVisible();
  await expect(
    page.locator('[data-infinite-footer="more models"]'),
  ).toHaveCount(0);
  expect(attempts).toBe(2);
});
