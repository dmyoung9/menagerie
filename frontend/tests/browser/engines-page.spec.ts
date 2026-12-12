import { expect, test } from './fixtures';

test('Engines has its own navigation page; Settings keeps the host controls', async ({
  page,
}) => {
  await page.goto('/#/settings');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save policy' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Engines', exact: true }),
  ).toHaveCount(0);

  const engineLink = navigation.getByRole('link', { name: 'Engines' });
  await expect(navigation.getByRole('list', { name: 'Run' })).toContainText(
    'Engines',
  );
  await engineLink.click();
  await expect(page).toHaveURL(/#\/engines$/);
  await expect(engineLink).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('heading', { name: 'Engines', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Example engine', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Install an engine', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Install an engine', exact: true }),
  ).toBeFocused();
  await page.getByRole('button', { name: 'Register existing engine' }).click();
  await expect(page.getByRole('dialog', { name: 'New engine' })).toBeVisible();
});

test('legacy engine deep links work and mobile nav closes after selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto('/#/settings/engines');
  await expect(page).toHaveURL(/#\/engines$/);
  await expect(
    page.getByRole('heading', { name: 'Installed engines', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle Sidebar' }).click();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(navigation).toBeVisible();
  await navigation.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(navigation).toBeHidden();
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
});

test('the pool wizard engine detour preserves the draft', async ({ page }) => {
  await page.goto('/#/deployments');
  await page.getByText('Advanced: runtime pools', { exact: true }).click();
  await page.getByRole('button', { name: 'New pool', exact: true }).click();
  const wizard = page.getByRole('dialog');
  await wizard
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Draft pool');
  await wizard
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/engines$/);
  await page.getByRole('button', { name: 'Return to pool setup' }).click();
  await expect(page).toHaveURL(/#\/deployments$/);
  await expect(
    wizard.getByRole('textbox', { name: 'Name', exact: true }),
  ).toHaveValue('Draft pool');
  await expect(
    wizard.getByRole('button', { name: 'Create pool', exact: true }),
  ).toBeVisible();
});

test('the deployment wizard can visit Engines and resume setup', async ({
  page,
  fixture,
}) => {
  fixture.registry.runtimes = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const wizard = page.getByRole('dialog');
  await wizard
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/engines$/);
  await page
    .getByRole('button', { name: 'Return to deployment', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/deployments$/);
  await expect(
    wizard.getByRole('heading', { name: 'Deploy model', exact: true }),
  ).toBeVisible();
});
