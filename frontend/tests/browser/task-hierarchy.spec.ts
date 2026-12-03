import { test, expect } from './fixtures';

test('configured models and setup lead; runtime ownership is advanced', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await expect(
    page.locator('.page-head').getByRole('button', { name: 'Deploy model' }),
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
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await dialog.getByLabel('Deployment name').fill('First model');
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/model-setups' || w.path === '/api/deployment-sets',
    ),
  ).toBe(false);
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect(dialog).toBeHidden();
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
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(dialog.getByLabel('Pool', { exact: true })).not.toBeVisible();
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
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
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(
    dialog.getByText('A compatible runtime is running.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeDisabled();
  expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
    false,
  );
  await dialog.getByRole('button', { name: 'Use a separate runtime' }).click();
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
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
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await dialog
    .getByLabel('Deployment name', { exact: true })
    .fill('Retained model');
  await dialog
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Simulate completed installation; no installer or external service is used.
  fixture.registry.runtimes = [engine];
  await page
    .getByRole('button', { name: 'Return to deployment', exact: true })
    .click();
  await expect(
    dialog.getByLabel('Deployment name', { exact: true }),
  ).toHaveValue('Retained model');
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/deployment-sets' || w.path === '/api/model-setups',
    ),
  ).toBe(false);
});

test('new deployment has a direct client handoff with the right model selected', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const form = page.getByRole('dialog', { name: 'Deploy model', exact: true });
  await form.getByLabel('Deployment name').fill('Connection test');
  await expect(
    form.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  await form.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(form).toBeHidden();
  const row = fixture.registry.deployments.find(
    (d) => d.name === 'Connection test',
  )!;
  await expect(page).toHaveURL(new RegExp('/deployments/' + row.id));
  await page
    .getByRole('button', { name: 'Connect this model', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Connections' }),
  ).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Model ID' })).toHaveValue(
    row.alias,
  );
  expect(
    fixture.writes.some(
      (w) =>
        w.path.includes('/start') ||
        w.path.includes('/load-model') ||
        w.path.includes('/completions'),
    ),
  ).toBe(false);
});
