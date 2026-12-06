import { test, expect } from './fixtures';

test('system picker fills a path without importing and cancellation preserves it', async ({
  page,
  fixture,
}) => {
  const selected = '/models/Éxample weights.gguf';
  await page.route('**/api/models/local/pick?kind=file', (route) =>
    route.fulfill({ json: { path: selected } }),
  );
  await page.route('**/api/models/local/pick?kind=directory', (route) =>
    route.fulfill({ json: { path: null } }),
  );
  await page.goto('/#/models');
  await page
    .getByRole('button', { name: 'Add from File', exact: true })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Browse GGUF files' }).click();
  await expect(dialog.getByRole('textbox')).toHaveValue(selected);
  await dialog
    .getByRole('button', { name: 'Browse Safetensors folders' })
    .click();
  await expect(dialog.getByRole('textbox')).toBeEnabled();
  await expect(dialog.getByRole('textbox')).toHaveValue(selected);
  expect(
    fixture.writes.some((entry) => entry.path === '/api/models/local'),
  ).toBe(false);
  await dialog
    .getByRole('button', { name: 'Add from File', exact: true })
    .click();
  expect(
    fixture.writes.find((entry) => entry.path === '/api/models/local')?.body,
  ).toEqual({
    path: selected,
  });
});

test('manual path remains usable if opening the system picker fails', async ({
  page,
}) => {
  await page.route('**/api/models/local/pick?kind=file', (route) =>
    route.fulfill({
      status: 503,
      json: { detail: 'No system picker is available.' },
    }),
  );
  await page.goto('/#/models');
  await page
    .getByRole('button', { name: 'Add from File', exact: true })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Browse GGUF files' }).click();
  await expect(dialog.getByRole('alert')).toContainText(
    'No system picker is available.',
  );
  await dialog.getByRole('textbox').fill('/model manually.gguf');
  await expect(
    dialog.getByRole('button', { name: 'Add from File', exact: true }),
  ).toBeEnabled();
});
