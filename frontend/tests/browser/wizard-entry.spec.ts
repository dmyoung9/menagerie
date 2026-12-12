import { pickOption } from './pick-option';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

const errors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const messages: string[] = [];
  errors.set(page, messages);
  page.on('pageerror', (error) => messages.push(String(error)));
});
test.afterEach(({ page }) => {
  expect(errors.get(page), 'No React/browser errors').toEqual([]);
});

const pageHead = (page: Page) => page.locator('.page-head');
const dialogOf = (page: Page) => page.getByRole('dialog');

test('Page head offers model setup and keeps pool management advanced', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await expect(
    pageHead(page).getByRole('button', { name: 'New pool', exact: true }),
  ).toHaveCount(0);
  await expect(
    pageHead(page).getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeVisible();
  await expect(
    pageHead(page).getByRole('button', { name: 'Add model', exact: true }),
  ).toHaveCount(0);

  await pageHead(page)
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: 'Deploy model', exact: true }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toHaveCount(1);
  await expect(dialog.locator('.steps li')).toHaveCount(0);
  await expect(dialog.getByLabel('Deployment name')).toHaveCount(1);
  await expect(dialog.getByLabel('Chat template')).not.toBeVisible();
  await expect(dialog.getByLabel('Model', { exact: true })).toBeVisible();
  const engine = dialog.getByLabel('Engine', { exact: true });
  await expect(engine).toBeVisible();
  await expect(engine).toHaveAttribute('data-value', 'engine');
  await expect(
    dialog.getByRole('button', { name: 'New pool', exact: true }),
  ).toHaveCount(0);
});

test('New pool opens a pool wizard that lists the pool-ready engine', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await page.getByText('Advanced: runtime pools', { exact: true }).click();
  await page.getByRole('button', { name: 'New pool', exact: true }).click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('New pool', { exact: true })).toBeVisible();
  // With the fixture runtime advertising models-preset, the engine dropdown
  // is populated instead of "No pool-ready engines". Selecting the offered
  // engine both verifies it is present and exercises the dropdown.
  await expect(dialog.getByLabel('Shared installed engine')).toBeVisible();
  await expect(dialog.getByText('No pool-ready engines')).toHaveCount(0);
  await pickOption(dialog.getByLabel('Shared installed engine'), {
    label: 'Example engine',
  });
  await expect(
    dialog.getByRole('button', { name: 'Create pool', exact: true }),
  ).toBeVisible();
});

test('empty library detour retains deployment intent', async ({
  page,
  fixture,
}) => {
  fixture.registry.models = [];
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  await dialogOf(page)
    .getByRole('button', { name: 'Discover models', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/models\/discover$/);
  await page
    .getByRole('button', { name: 'Return to deployment', exact: true })
    .click();
  await expect(
    dialogOf(page).getByRole('button', {
      name: 'Discover models',
      exact: true,
    }),
  ).toBeVisible();
});
