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
    pageHead(page).getByRole('button', { name: 'New runtime', exact: true }),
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
    dialog.getByRole('button', { name: 'New runtime', exact: true }),
  ).toHaveCount(0);
});

test('New runtime opens a pool wizard that lists the pool-ready engine', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await page.getByText('Advanced: runtimes', { exact: true }).click();
  await page.getByRole('button', { name: 'New runtime', exact: true }).click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('New runtime', { exact: true })).toBeVisible();
  // With the fixture runtime advertising models-preset, the engine dropdown
  // is populated instead of "No engines support model routing". Selecting the offered
  // engine both verifies it is present and exercises the dropdown.
  await expect(dialog.getByLabel('Shared installed engine')).toBeVisible();
  await expect(
    dialog.getByText('No engines support model routing'),
  ).toHaveCount(0);
  await pickOption(dialog.getByLabel('Shared installed engine'), {
    label: 'Example engine',
  });
  await expect(
    dialog.getByRole('button', { name: 'Create runtime', exact: true }),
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

for (const width of [390, 1280]) {
  test(`a long engine list searches in place without replacing its form at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const [engine] = fixture.registry.runtimes;
    fixture.registry.runtimes.push(
      ...Array.from({ length: 15 }, (_, index) => ({
        ...engine,
        id: `engine-${index}`,
        name: `Alternate build ${index}`,
      })),
    );
    await page.goto('/#/deployments');
    await pageHead(page)
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    const form = dialogOf(page);
    const draft = form.getByLabel('Deployment name', { exact: true });
    await draft.fill('My unsaved deployment');
    const picker = form.getByLabel('Engine', { exact: true });
    await picker.click();
    const popup = page.locator('[data-slot="option-picker-list"]');
    const search = popup.getByRole('combobox', {
      name: 'Search engine choices',
    });
    await expect(search).toBeFocused();
    await search.fill('no such engine');
    await expect(popup.getByText('No matching choices.')).toBeVisible();
    await search.fill('Alternate build 14');
    await expect(popup.getByRole('option')).toHaveCount(1);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(popup).toBeHidden();
    await expect(picker).toHaveAttribute('data-value', 'engine-14');
    await expect(draft).toHaveValue('My unsaved deployment');
    await picker.click();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
    await search.press('Escape');
    await expect(popup).toBeHidden();
    await expect(form).toBeVisible();
    await expect(picker).toBeFocused();
    expect(
      fixture.writes.filter(
        ({ path }) =>
          !['/api/capabilities/preview', '/api/resources/preview'].includes(
            path,
          ),
      ),
    ).toEqual([]);
  });
}
