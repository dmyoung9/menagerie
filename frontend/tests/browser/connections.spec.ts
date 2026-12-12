import { pickOption } from './pick-option';
import AxeBuilder from '@axe-core/playwright';
import { test, expect, navigate } from './fixtures';

test('Connections separates direct API access from harness discovery and static export', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 820 });
  await page.route('**/api/integration/opencode/export', (route) =>
    route.fulfill({ json: { path: '/example/opencode.json' } }),
  );
  await page.goto('/#/overview');
  await navigate(page, 'Connections');
  await expect(page.getByRole('heading', { name: 'Direct API' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Harness integrations' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Copy base URL' }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Model ID', exact: true })).toHaveAttribute(
    'data-value',
    'ready',
  );
  await page.getByText('Set up discovery', { exact: true }).click();
  await expect(
    page.getByText(/menagerie plugin install --gateway-port/),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Export configuration' }),
  ).toBeHidden();
  await page
    .getByText('Use static configuration instead', { exact: true })
    .click();
  await page.getByRole('button', { name: 'Export configuration' }).click();
  await expect(page.getByText('Saved to /example/opencode.json')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Model ID', exact: true })).toHaveAttribute(
    'data-value',
    'ready',
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(
    (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze())
      .violations,
  ).toEqual([]);
  expect(
    fixture.writes.some((w) =>
      /\/(start|load-model|completions)$/.test(w.path),
    ),
  ).toBe(false);
});

test('an unavailable model shortcut does not silently substitute another model', async ({
  page,
}) => {
  await page.goto('/#/connections?model=missing-model');
  const select = page.getByRole('button', { name: 'Model ID', exact: true });
  await expect(select).toHaveAttribute('data-value', '');
  await expect(
    page.getByText('The requested model ID is no longer available.'),
  ).toBeVisible();
  await expect(page.getByText('Example request', { exact: true })).toBeHidden();
  await pickOption(select, 'ready');
  await expect(
    page.getByText('Example request', { exact: true }),
  ).toBeVisible();
});

test('harness setup is available before the first deployment', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.goto('/#/connections');
  await expect(
    page.getByText('No models are available to clients yet.', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Go to deployments' }),
  ).toBeVisible();
  await expect(page.getByRole('heading', { name: 'OpenCode' })).toBeVisible();
});
