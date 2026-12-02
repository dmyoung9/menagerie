import { test, expect } from './fixtures';

test('configured models and setup lead; runtime ownership is advanced', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await expect(
    page.locator('.page-head').getByRole('button', { name: 'Set up model' }),
  ).toBeVisible();
  await expect(
    page.locator('.page-head').getByRole('button', { name: 'New pool' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'New pool', exact: true }),
  ).not.toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Example pool', exact: true }),
  ).not.toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'Model', exact: true }),
  ).toBeVisible();
  await page.getByLabel('Search configured models').fill('no such model');
  await expect(
    page.getByText('No matching models', { exact: true }),
  ).toBeVisible();
  await page.getByText('Advanced: runtime pools', { exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'New pool', exact: true }),
  ).toBeVisible();
});

test('first model saves an inline owner without a pool creation detour or inference', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  fixture.registry.deployments = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Set up model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Set up model',
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByLabel('Engine', { exact: true })).toHaveValue(
    'engine',
  );
  await expect(dialog.getByLabel('Pool', { exact: true })).not.toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('First model');
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/model-setups' || w.path === '/api/deployment-sets',
    ),
  ).toBe(false);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', {
      name: 'Make available without loading',
      exact: true,
    })
    .click();
  await expect(
    dialog.getByText('First model is available', { exact: true }),
  ).toBeVisible();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({
    name: 'First model',
    pool: { runtime_id: 'engine', port: 8120, idle_timeout: 300 },
    port: null,
  });
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/deployment-sets' ||
        w.path.includes('/start') ||
        w.path.includes('completions'),
    ),
  ).toBe(false);
});

test('a sole unloaded pool is reused without requiring a pool decision', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Set up model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Set up model',
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByLabel('Pool', { exact: true })).not.toBeVisible();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', {
      name: 'Make available without loading',
      exact: true,
    })
    .click();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({ pool_id: 'pool', gpu: 0 });
});

test('a loaded runtime is not interrupted or silently duplicated', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Set up model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Set up model',
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(
    dialog.getByText('A compatible runtime is already running.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Continue', exact: true }),
  ).toBeDisabled();
  expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
    false,
  );
  await dialog.getByRole('button', { name: 'Use a separate runtime' }).click();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', {
      name: 'Make available without loading',
      exact: true,
    })
    .click();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({
    pool: { runtime_id: 'engine', port: 8120 },
  });
  expect(
    fixture.writes.some(
      (w) => w.path.includes('/stop') || w.path.includes('/start'),
    ),
  ).toBe(false);
});

test('model engine-installation detour returns directly to the preserved model draft', async ({
  page,
  fixture,
}) => {
  const engine = fixture.registry.runtimes[0];
  fixture.registry.runtimes = [];
  fixture.sets = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Set up model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Set up model',
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Retained model');
  await dialog
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Simulate completed installation; no installer or external service is used.
  fixture.registry.runtimes = [engine];
  await page
    .getByRole('button', { name: 'Return to model setup', exact: true })
    .click();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(
    'Retained model',
  );
  await expect(dialog.getByLabel('Engine', { exact: true })).toHaveValue(
    'engine',
    { timeout: 10000 },
  );
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/deployment-sets' || w.path === '/api/model-setups',
    ),
  ).toBe(false);
});

test('saved model editing keeps its engine and policy when the owner becomes loaded', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Set up model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Set up model',
    exact: true,
  });
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Stable setup');
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', { name: 'Make available and load', exact: true })
    .click();
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeVisible();
  fixture.sets[0].state = 'READY';
  fixture.registry.runtimes.push({
    ...fixture.registry.runtimes[0],
    id: 'other-engine',
  });
  await page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/status',
  );
  await page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/registry/runtimes',
  );
  await dialog
    .getByRole('button', { name: 'Back', exact: true })
    .first()
    .click();
  await expect(
    dialog.getByRole('button', { name: 'Continue', exact: true }),
  ).toBeEnabled();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', {
      name: 'Make available without loading',
      exact: true,
    })
    .click();
  await expect(
    dialog.getByText('Stable setup is available', { exact: true }),
  ).toBeVisible();
  expect(
    fixture.writes.filter((w) => w.path.startsWith('/api/model-setups')).at(-1)
      ?.body,
  ).toMatchObject({
    runtime_id: 'engine',
    allow_eviction: false,
    idle_timeout: 300,
  });
});
