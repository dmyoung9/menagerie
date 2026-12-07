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

test('engine picker fills only the native executable, without registering it', async ({
  page,
  fixture,
}) => {
  let picks = 0;
  await page.route('**/api/models/local/pick?kind=executable', (route) => {
    picks += 1;
    return route.fulfill({
      json: { path: picks === 1 ? '/bin/llama server' : null },
    });
  });
  await page.goto('/#/settings/engines');
  await page.getByRole('button', { name: 'Register existing engine' }).click();
  const field = page.getByRole('textbox', { name: 'Executable path' });
  const browse = page.getByRole('button', {
    name: 'Browse for engine executable',
  });
  await browse.click();
  await expect(field).toHaveValue('/bin/llama server');
  await browse.click();
  await expect(browse).toBeEnabled();
  await expect(field).toHaveValue('/bin/llama server');
  await page
    .getByRole('combobox', { name: 'Execution', exact: true })
    .selectOption('docker');
  await expect(browse).toHaveCount(0);
  expect(fixture.writes.some((entry) => entry.path.includes('/runtimes'))).toBe(
    false,
  );
});

test('projector and external draft pickers update only the deployment draft', async ({
  page,
  fixture,
}) => {
  const projector = '/models/vision projector.gguf';
  const draft = '/models/speculative draft.gguf';
  let picks = 0;
  await page.route(
    '**/api/models/local/pick?kind=companion&model_id=model',
    (route) =>
      route.fulfill({ json: { path: ++picks === 1 ? projector : draft } }),
  );
  Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
    mmproj: { type: 'string' },
    'spec-type': { type: 'string', choices: ['draft-simple'] },
    'spec-draft-model': { type: 'string' },
  });
  await page.goto('/#/deployments/idle/configuration');
  await page
    .getByText('Use a projector file on this computer', { exact: true })
    .click();
  await page.getByRole('button', { name: 'Browse for projector' }).click();
  await expect(
    page.getByRole('textbox', { name: 'Projector file path' }),
  ).toHaveValue(projector);
  await page
    .getByRole('combobox', { name: 'Speculative decoding method' })
    .selectOption('draft-simple');
  await page.getByText('Use a local draft file', { exact: true }).click();
  await page.getByRole('button', { name: 'Browse for draft model' }).click();
  await expect(
    page.getByRole('textbox', { name: 'Draft file path' }),
  ).toHaveValue(draft);
  expect(
    fixture.writes.some((entry) => entry.path.includes('/deployments/idle')),
  ).toBe(false);
});
