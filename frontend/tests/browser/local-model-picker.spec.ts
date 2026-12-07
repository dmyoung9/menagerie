import { test, expect } from './fixtures';

for (const selected of [
  '/models/Éxample weights.gguf',
  '/models/model snapshot',
]) {
  test(`Add from File opens one system picker and reviews ${selected}`, async ({
    page,
    fixture,
  }) => {
    let release!: () => void;
    const selection = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route('**/api/models/local/pick?kind=model', async (route) => {
      await selection;
      await route.fulfill({ json: { path: selected } });
    });
    await page.goto('/#/models');
    const request = page.waitForRequest('**/api/models/local/pick?kind=model');
    await page
      .getByRole('button', { name: 'Add from File', exact: true })
      .first()
      .click();
    await request;
    const dialog = page.getByRole('dialog');
    await expect(dialog).toHaveCount(0);
    release();
    await expect(dialog.getByRole('textbox')).toHaveValue(selected);
    expect(
      fixture.writes.some((entry) => entry.path === '/api/models/local'),
    ).toBe(false);
    await dialog
      .getByRole('button', { name: 'Add from File', exact: true })
      .click();
    expect(
      fixture.writes.find((entry) => entry.path === '/api/models/local')?.body,
    ).toEqual({ path: selected });
  });
}

test('cancelling the system picker does not open a dialog or import', async ({
  page,
  fixture,
}) => {
  await page.route('**/api/models/local/pick?kind=model', (route) =>
    route.fulfill({ json: { path: null } }),
  );
  await page.goto('/#/models');
  const response = page.waitForResponse('**/api/models/local/pick?kind=model');
  await page
    .getByRole('button', { name: 'Add from File', exact: true })
    .first()
    .click();
  await response;
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(
    fixture.writes.some((entry) => entry.path === '/api/models/local'),
  ).toBe(false);
});

test('manual path remains usable if opening the system picker fails', async ({
  page,
}) => {
  await page.route('**/api/models/local/pick?kind=model', (route) =>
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
  await expect(
    dialog.getByText('No system picker is available.'),
  ).toBeVisible();
  await dialog.getByRole('textbox').fill('/model manually.gguf');
  await expect(
    dialog.getByRole('button', { name: 'Add from File', exact: true }),
  ).toBeEnabled();
});
