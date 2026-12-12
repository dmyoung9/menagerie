import { openPicker } from './pick-option';
import type { Page } from '@playwright/test';
import { test, expect } from './network';

const errors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const messages: string[] = [];
  errors.set(page, messages);
  page.on('pageerror', (error) => messages.push(String(error)));
});
test.afterEach(({ page }) => {
  expect(errors.get(page), 'No React/browser errors').toEqual([]);
});

test('JSON validation survives callback churn and reports external replacements once', async ({
  page,
}) => {
  await page.goto('/tests/effects.html');
  await page.getByText('JSON value', { exact: true }).click();
  const input = page.getByRole('textbox', { name: 'JSON value' });
  const reports = page.getByLabel('Validation reports');
  await input.fill('{broken');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(reports).toHaveText('0:false');
  await page.getByRole('button', { name: 'Rerender parent' }).click();
  await expect(input).toHaveValue('{broken');
  await expect(reports).toHaveText('0:false');
  await page.getByRole('button', { name: 'Replace value' }).click();
  await expect(input).toHaveValue('{\n  "count": 2\n}');
  await expect(input).toHaveAttribute('aria-invalid', 'false');
  await expect(reports).toHaveText('0:false,1:true');
  await page.getByRole('button', { name: 'Rerender parent' }).click();
  await expect(reports).toHaveText('0:false,1:true');
});

test('catalog effects switch API clients and ignore the old in-flight response', async ({
  page,
}) => {
  await page.goto('/tests/effects.html?scenario=variant');
  await expect(page.getByLabel('API calls')).toContainText(
    'original:revisions',
  );
  await page.evaluate(() => window.dispatchEvent(new Event('replace-client')));
  await page.getByText('1 file included', { exact: true }).click();
  await expect(page.getByText('Pinned commit: replacement')).toBeVisible();
  await expect(
    (
      await openPicker(
        page.getByRole('button', { name: 'Revision', exact: true }),
      )
    ).filter({ hasText: 'replacement · branch' }),
  ).toHaveCount(1);
  await expect(page.getByLabel('API calls')).toHaveText(
    'original:files,original:revisions,replacement:files,replacement:revisions',
  );
  await page.evaluate(() =>
    window.dispatchEvent(new Event('resolve-original')),
  );
  await expect(page.getByLabel('API calls')).toContainText(
    'original:completed',
  );
  await expect(page.getByText('Pinned commit: replacement')).toBeVisible();
  await expect(
    page.getByText('Pinned commit: original', { exact: true }),
  ).toHaveCount(0);
});

test('wizard preserves explicit edits on polling and schema refresh without seeding defaults', async ({
  page,
}) => {
  await page.route('**/api/resources/preview', (route) =>
    route.fulfill({
      json: {
        members: [],
        gpus: [],
        ram_available_mib: 0,
        ram_headroom_mib: 0,
        ram_draft_mib: 0,
        ram_remaining_mib: 0,
      },
    }),
  );
  // The wizard previews the generated API identifier from the name. The request
  // carries the name as a query string, so match by path. Serve a valid server
  // contract shape so the suggestion request is fulfilled.
  await page.route(/\/api\/deployments\/alias\/suggest/, (route) =>
    route.fulfill({
      json: {
        alias: 'new-deployment',
        base: 'new-deployment',
        mode: 'generated',
      },
    }),
  );
  await page.route(/\/api\/runtimes\/.+\/capabilities$/, (route) =>
    route.fulfill({ json: {} }),
  );
  await page.route('**/api/capabilities/preview', (route) =>
    route.fulfill({
      json: { model: {}, effective: {}, warnings: [], recommendations: [] },
    }),
  );
  await page.goto('/tests/effects.html?scenario=wizard');
  await page.getByRole('button', { name: 'Generation', exact: true }).click();
  const input = page.getByRole('spinbutton', { name: 'Temperature' });
  await expect(input).toHaveValue('');
  await input.fill('0.7');
  await input.blur();
  await page.evaluate(() => window.dispatchEvent(new Event('poll-registry')));
  await expect(page.getByLabel('Registry snapshot')).toHaveText('1');
  await expect(input).toHaveValue('0.7');
  await page.evaluate(() => window.dispatchEvent(new Event('change-schema')));
  await expect(input).toHaveValue('0.7');
  await page.evaluate(() => window.dispatchEvent(new Event('replace-engine')));
  await expect(input).toHaveValue('');
});
