import { test, expect, openCard } from './fixtures';
import { deploymentDraft, deploymentSetDraft } from '../../src/contracts';

test('new deployments leave tuning and device placement to the engine', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .getByRole('button', { name: 'New deployment', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Automatic');
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  await expect(dialog.getByLabel('GPU', { exact: true })).toHaveValue('');
  await dialog
    .getByRole('button', { name: 'Save deployment', exact: true })
    .click();
  await expect(dialog).toBeHidden();
  const saved = deploymentDraft(
    fixture.writes.find((w) => w.path === '/api/deployments')!.body,
  );
  expect(saved.gpu).toBeNull();
  expect(saved.configuration!.config).toEqual({});
});

test('a native pool remains a pool even with one model and round-trips its policy', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .getByRole('button', { name: 'New deployment', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Native pool');
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  await dialog.getByLabel('Lifecycle owner').selectOption('runtime');
  await openCard(page, 'diagnostics');
  await expect(
    dialog.getByLabel('Engine arguments', { exact: true }),
  ).toHaveAttribute('readonly', '');
  await expect(
    dialog.getByRole('combobox', { name: 'Mode', exact: true }),
  ).toBeDisabled();
  await dialog
    .getByRole('button', { name: 'Save deployment', exact: true })
    .click();
  await expect(dialog).toBeHidden();
  const saved = deploymentSetDraft(
    fixture.writes.find((w) => w.path === '/api/deployment-sets')!.body,
  );
  expect(saved.engine_pool).toBe(true);
  expect(saved.residency).toBe('on-demand');
  expect(saved.allow_eviction).toBe(false);
  expect(saved.members[0].configuration!.config).toEqual({});
});

test('native pool device visibility is edited once and saved for all members', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .getByRole('button', { name: 'New deployment', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Shared pool');
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  await dialog.getByLabel('Lifecycle owner').selectOption('runtime');
  const gpu = dialog.getByLabel('GPU', { exact: true });
  await expect(gpu).toHaveCount(1);
  await gpu.selectOption('0');
  await expect(
    dialog
      .locator('[data-model-index="1"]')
      .getByRole('combobox', { name: 'Engine', exact: true }),
  ).toBeDisabled();
  await dialog
    .getByRole('button', { name: 'Save deployment', exact: true })
    .click();
  await expect(dialog).toBeHidden();
  const saved = deploymentSetDraft(
    fixture.writes.find((entry) => entry.path === '/api/deployment-sets')!.body,
  );
  expect(saved.members.map((member) => member.gpu)).toEqual([0, 0]);
  expect(new Set(saved.members.map((member) => member.port)).size).toBe(2);
  expect(new Set(saved.members.map((member) => member.alias)).size).toBe(2);
  expect(
    new Set(saved.members.map((member) => member.configuration!.runtime_id))
      .size,
  ).toBe(1);
});

test('existing setup reviews a running shared runtime without adding a pool step', async ({
  page,
  fixture,
}) => {
  fixture.registry.runtimes[0].execution_kind = 'native';
  fixture.registry.runtimes[0].capabilities!.mechanisms = { router: true };
  const submissions: unknown[] = [];
  await page.route('**/api/shared-model-setups/preview', (route) =>
    route.fulfill({
      json: { models: ['First model'], reload: true, token: 'reviewed' },
    }),
  );
  await page.route('**/api/shared-model-setups', (route) => {
    submissions.push(route.request().postDataJSON());
    return route.fulfill({ json: fixture.registry.deployments[0] });
  });
  await page.goto('/#/deployments');
  await page
    .getByRole('button', { name: 'New deployment', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'New deployment' });
  await dialog.getByLabel('Name', { exact: true }).fill('Second model');
  await dialog.getByRole('button', { name: 'Add model', exact: true }).click();
  const save = dialog.getByRole('button', {
    name: 'Save deployment',
    exact: true,
  });
  await save.click();
  const review = page.getByRole('alertdialog');
  await expect(review.getByText(/wait for active requests/)).toBeVisible();
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(submissions).toHaveLength(0);
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(
    'Second model',
  );
  await save.click();
  await review.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(submissions).toMatchObject([
    { deployment: { name: 'Second model' }, reviewed_runtime: 'reviewed' },
  ]);
});
