import { test, expect } from './fixtures';
import * as contracts from '../../src/contracts';
import { recordValue } from '../../src/decode';

test('Discover renders public Hugging Face results with null SDK fields', async ({
  page,
}) => {
  await page.route(/\/api\/catalog\/hf\?q=/, (route) =>
    route.fulfill({
      json: [
        {
          id: 'fixture/public-model',
          gated: null,
          downloads: null,
          tags: null,
        },
      ],
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('qwen');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(
    page
      .getByRole('group', { name: 'fixture/public-model', exact: true })
      .getByRole('heading', { name: 'public-model', exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/^\d[\d,.]* downloads?$/i)).toHaveCount(0);
  await expect(page.getByText('Sign-in required', { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('link', { name: 'Open fixture/public-model', exact: true }),
  ).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('malformed registry responses recover automatically without showing an empty inventory', async ({
  page,
}) => {
  await page.route('**/api/registry/models', (route) =>
    route.fulfill({ json: { not: 'an array' } }),
  );
  await page.goto('/#/models');
  await expect(
    page.getByText('Couldn’t load models yet. Retrying automatically.'),
  ).toBeVisible();
  await expect(page.getByText('No models yet', { exact: true })).toHaveCount(0);
  await page.unroute('**/api/registry/models');
  await expect(
    page.getByText('Couldn’t load models yet.', { exact: false }),
  ).toBeHidden();
  await expect(
    page.getByRole('heading', { name: 'Example 27B', exact: false }),
  ).toBeVisible();
});

test('valid JSON with an invalid argument shape blocks saving; extensions survive a valid edit', async ({
  page,
  fixture,
}) => {
  // `idle` is a starter-pool member; pooled members lock their engine args and
  // carry no port. Detach it so this standalone Configuration page stays
  // editable, and give it the endpoint port a standalone deployment requires
  // (the "Private port" field is required and empty otherwise).
  fixture.sets[0].member_ids = fixture.sets[0].member_ids.filter(
    (id) => id !== 'idle',
  );
  const target = fixture.registry.deployments[1];
  if (!target) throw new Error('Expected fixture deployment');
  target.port = 8121;
  target.catalog = contracts.modelCatalog({
    vendor: { retain: true },
    model: { compatibility: { reasoningField: 'reasoning_content' } },
  });
  await page.goto('/#/deployments/idle/configuration');
  const dialog = page.locator('main');
  await dialog.locator('[data-settings-section="diagnostics"] summary').click();
  const args = dialog.getByRole('textbox', {
    name: 'Engine arguments',
    exact: true,
  });
  await args.fill('{"not":"an array"}');
  await expect(args).toHaveAttribute('aria-invalid', 'true');
  await expect(
    dialog.getByRole('button', { name: 'Apply', exact: true }),
  ).toBeDisabled();
  expect(
    fixture.writes.filter((write) =>
      write.path.startsWith('/api/model-setups'),
    ),
  ).toEqual([]);
  await args.fill('["--fixture-control"]');
  await dialog.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect
    .poll(
      () => fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
    )
    .toBe(2);
  const write = fixture.writes.find((entry) =>
    entry.path.startsWith('/api/model-setups'),
  );
  const saved = contracts.deploymentDraft(write?.body);
  expect(saved.raw_args).toEqual(['--fixture-control']);
  const catalog = recordValue(saved.catalog);
  expect(catalog.vendor).toEqual({ retain: true });
  expect(recordValue(catalog.model).compatibility).toEqual({
    reasoningField: 'reasoning_content',
  });
});

test('multi-model groups render without a member alias or profile on the group itself', async ({
  page,
  fixture,
}) => {
  fixture.sets.push({
    id: 'group',
    revision: 1,
    name: 'Paired models',
    enabled: true,
    state: 'STOPPED',
    multi_model: true,
    member_ids: ['idle', 'inactive'],
    members: fixture.registry.deployments.slice(1),
    lifecycle: { serving: true },
  });
  await page.goto('/#/deployments/group');
  await expect(
    page.getByRole('heading', { name: 'Paired models', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Models', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByText('Example idle', { exact: true }).first(),
  ).toBeVisible();
});
