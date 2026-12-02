import { test, expect } from './fixtures';

test('overview leads with client access and keeps detailed hardware one click away', async ({
  page,
}) => {
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '2 models available to clients' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Deployments', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Send test prompt' }),
  ).toHaveCount(0);
  await page.getByRole('link', { name: 'Hardware', exact: true }).click();
  await expect(page).toHaveURL(/#\/hardware$/);
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'GPU processes' }),
  ).toBeVisible();
});

test('installed weights get a direct first deployment action, not another download prompt', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: 'Deploy your first model' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Discover models' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Deploy model' }),
  ).toBeVisible();
});

test('a failed model points to its own recovery instead of opening a global warning', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments[1].state = 'FAILED';
  await page.goto('/');
  const attention = page.getByRole('region', {
    name: 'Models that need attention',
  });
  await expect(attention).toContainText('Example idle didn’t load.');
  await attention.getByRole('link', { name: 'View deployment' }).click();
  await expect(page).toHaveURL(/\/deployments\/idle$/);
});

test('empty installation retains discover and local-model actions', async ({
  page,
  fixture,
}) => {
  // A truly empty installation also has no pools.
  fixture.registry.models = [];
  fixture.registry.runtimes = [];
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.goto('/');
  await expect(
    page.getByRole('button', { name: 'Discover models', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Add from File', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Get your first response', { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Discover models', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/models\/discover$/);
});

test('unloading another deployment still requires consent', async ({
  page,
}) => {
  await page.route('**/api/**/idle/validate', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        errors: [],
        warnings: ['1.0 GiB over budget'],
        estimates: {
          idle: {
            peak_mib: 6800,
            ram_mib: null,
            basis: 'observed',
            sample_count: 2,
            file_size_bytes: 8 * 1024 ** 3,
            kv_mib: null,
            profile_hash: 'fixture-config',
            provenance: 'Observed fixture peaks',
          },
        },
        stops: ['ready'],
        plan_token: 'review-token',
      }),
    }),
  );
  await page.goto('/#/deployments/idle');
  await page
    .getByRole('button', { name: 'Review and load', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeDisabled();
  await dialog.getByRole('checkbox', { name: 'Approve these unloads' }).check();
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeEnabled();
});
