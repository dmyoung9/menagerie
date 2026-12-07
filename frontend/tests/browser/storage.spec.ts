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

test('managed model removal keeps the model and offers a pinned re-download', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  Object.assign(model, { source: 'huggingface', repo: 'example/model' });
  const token = 'b'.repeat(64);
  let removes = 0;
  let restores = 0;
  await page.route('**/api/models/model/storage/removal', (route) =>
    route.fulfill({
      json: {
        available: true,
        plan: { bytes: 8 * 1024 ** 3, deployments: ['Example idle'], token },
      },
    }),
  );
  await page.route('**/api/models/model/storage/remove?*', (route) => {
    removes++;
    model.storage_missing = ['weight-0'];
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    return route.fulfill({
      json: { removed: 1, bytes: 8 * 1024 ** 3, skipped: 0 },
    });
  });
  await page.route('**/api/models/model/storage/restore', (route) => {
    restores++;
    return route.fulfill({ json: { id: 'restore-job', state: 'QUEUED' } });
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const review = page.getByRole('button', { name: 'Review file removal' });
  await review.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Example idle');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(removes).toBe(0);
  await review.click();
  await dialog.getByRole('button', { name: 'Remove downloaded files' }).click();
  await expect(
    page.getByText('Download required', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Re-download model files' }).click();
  await expect(
    page.getByText('Re-download queued. Follow its progress in Downloads.'),
  ).toBeVisible();
  expect(removes).toBe(1);
  expect(restores).toBe(1);
});

test('Files shows the published weight name instead of its backing cache path', async ({
  page,
  fixture,
}) => {
  const path = '/fixture/cache/blobs/ab/abcdef0123456789';
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    local_path: path,
    weight_files: ['Model-Q4_K_M.gguf'],
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(
    page.getByText('Model-Q4_K_M.gguf', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(path, { exact: true })).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Inspect metadata', exact: true })
    .click();
  await expect(page.getByText(path, { exact: true })).not.toBeVisible();
});
