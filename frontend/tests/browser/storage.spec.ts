import { expect, test } from './fixtures';

test('storage shows measured usage and clears only a reviewed set of old partial downloads', async ({
  page,
}) => {
  const token = 'a'.repeat(64);
  const size = 256 * 1024 ** 2;
  let cleared = false;
  let calls = 0;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: 10 * 1024 ** 3, complete: true },
          {
            id: 'partial_downloads',
            bytes: cleared ? 0 : size,
            complete: true,
          },
        ],
        volume: { total_bytes: 64 * 1024 ** 3, free_bytes: 32 * 1024 ** 3 },
      },
    }),
  );
  await page.route('**/api/storage/partial-downloads', (route) =>
    route.fulfill({ json: { supported: true, count: 1, bytes: size, token } }),
  );
  await page.route('**/api/storage/partial-downloads/clear?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    calls++;
    cleared = true;
    return route.fulfill({ json: { removed: 1, bytes: size, skipped: 0 } });
  });
  await page.goto('/#/settings/storage');
  await expect(page.getByText('10.0 GiB', { exact: true })).toBeVisible();
  await expect(page.getByText('256.0 MiB', { exact: true })).toBeVisible();
  const review = page.getByRole('button', {
    name: 'Review old partial downloads',
  });
  const dialog = page.getByRole('alertdialog');
  await review.click();
  await expect(dialog).toContainText('those bytes will download again');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(calls).toBe(0);
  await review.click();
  await dialog.getByRole('button', { name: 'Clear partial downloads' }).click();
  await expect(
    page.getByText('Cleared 1 partial download (256.0 MiB).'),
  ).toBeVisible();
  await expect(page.getByText('0 MiB', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
});
