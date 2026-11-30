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
    pageHead(page).getByRole('button', { name: 'Set up model', exact: true }),
  ).toBeVisible();
  await expect(
    pageHead(page).getByRole('button', { name: 'Add model', exact: true }),
  ).toHaveCount(0);

  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Set up model', { exact: true })).toBeVisible();
  // Three steps, unchanged labels.
  const steps = dialog.locator('.steps li');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('Choose model');
  await expect(steps.nth(1)).toContainText('Review setup');
  await expect(steps.nth(2)).toContainText('Make available');
  // Step 0 shows a Model select; the engine is inherited from the pool, so
  // there is no Engine select in the model wizard.
  await expect(dialog.getByLabel('Model', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Engine', { exact: true })).toHaveCount(0);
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
  await dialog
    .getByLabel('Shared installed engine')
    .selectOption({ label: 'Example engine' });
  await expect(
    dialog.getByRole('button', { name: 'Create pool', exact: true }),
  ).toBeVisible();
});

test('fresh setup visits Engines and returns to the preserved pool and deployment drafts after installation', async ({
  page,
  fixture,
}) => {
  const engine = fixture.registry.runtimes[0];
  fixture.registry.runtimes = [];
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.route('**/api/engines/releases', (route) =>
    route.fulfill({
      json: {
        engines: [
          {
            id: 'prism',
            protocol: 'llama.cpp',
            name: 'Router engine',
            releases: [{ id: 'test-cpu', version: 'test', backend: 'cpu' }],
          },
          {
            id: 'vllm',
            protocol: 'vllm',
            name: 'Not a native router',
            releases: [{ id: 'other', version: 'test', backend: 'cuda' }],
          },
        ],
      },
    }),
  );
  let installs = 0;
  await page.route('**/api/engines/install', (route) => {
    expect(route.request().postDataJSON()).toEqual({ recipe_id: 'test-cpu' });
    installs++;
    return route.fulfill({ json: { id: 'install', state: 'QUEUED' } });
  });
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  const dialog = dialogOf(page);
  await expect(
    dialog.getByText(
      "The selected pool's runtime, device and policy are inherited.",
    ),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Continue', exact: true }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Preserved member');
  await dialog.getByText('Runtime settings', { exact: true }).click();
  await dialog
    .getByRole('button', { name: 'Create a pool', exact: true })
    .click();
  await expect(dialog.getByText('New pool', { exact: true })).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('First pool');
  await dialog.getByLabel('Serving port', { exact: true }).fill('8125');
  await dialog.getByLabel('Serving port', { exact: true }).blur();
  await dialog
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await expect(dialog).toHaveCount(0);
  const catalog = page.getByRole('region', { name: 'Install engines' });
  await expect(
    catalog.getByRole('heading', { name: 'Router engine', exact: true }),
  ).toBeVisible();
  await expect(
    catalog.getByText('Not a native router', { exact: true }),
  ).toBeVisible();
  await catalog
    .locator('.engine-row')
    .filter({ hasText: 'Router engine' })
    .getByRole('button', { name: 'Install', exact: true })
    .click();
  expect(installs).toBe(1);
  expect(fixture.writes.some((w) => w.path === '/api/deployment-sets')).toBe(
    false,
  );
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await expect(dialog).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Return to pool setup' }),
  ).toBeVisible();
  fixture.registry.runtimes = [
    { ...engine, managed: { recipe_id: 'test-cpu' } },
  ];
  await expect(dialog.getByLabel('Shared installed engine')).toBeVisible({
    timeout: 10000,
  });
  await expect(page).toHaveURL(/#\/deployments$/);
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(
    'First pool',
  );
  await expect(dialog.getByLabel('Serving port', { exact: true })).toHaveValue(
    '8125',
  );
  await dialog.getByLabel('Shared installed engine').selectOption(engine.id);
  await dialog
    .getByRole('button', { name: 'Create pool', exact: true })
    .click();
  await expect(dialog.getByText('Set up model', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(
    'Preserved member',
  );
  await dialog.getByText('Runtime settings', { exact: true }).click();
  await expect(dialog.getByLabel('Pool', { exact: true })).toHaveValue(
    /^pool:/,
  );
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog
    .getByRole('button', {
      name: 'Make available without loading',
      exact: true,
    })
    .click();
  await expect(
    dialog.getByText('Preserved member is available', { exact: true }),
  ).toBeVisible();
  expect(
    fixture.writes.some(
      (w) => w.path.includes('/start') || w.path.includes('completions'),
    ),
  ).toBe(false);
});

test('failed engine installation stays on Engines and manual return preserves the originating pool', async ({
  page,
  fixture,
}) => {
  fixture.registry.runtimes = [];
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.route('**/api/engines/releases', (route) =>
    route.fulfill({
      json: {
        engines: [
          {
            id: 'llama.cpp',
            name: 'Router',
            releases: [{ id: 'test-cpu', version: 'test', backend: 'cpu' }],
          },
        ],
      },
    }),
  );
  await page.route('**/api/engines/install', (route) =>
    route.fulfill({
      status: 503,
      json: { detail: 'Synthetic install failure' },
    }),
  );
  await page.goto('/#/models/installed/model');
  await dialogOf(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  await dialogOf(page)
    .getByRole('button', { name: 'Continue', exact: true })
    .click();
  await dialogOf(page).getByText('Runtime settings', { exact: true }).click();
  await dialogOf(page)
    .getByRole('button', { name: 'Create a pool', exact: true })
    .click();
  await dialogOf(page).getByLabel('Name', { exact: true }).fill('Kept pool');
  await dialogOf(page)
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await page
    .getByRole('region', { name: 'Install engines' })
    .getByRole('button', { name: 'Install', exact: true })
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Synthetic install failure' }),
  ).toBeVisible();
  await expect(page).toHaveURL(/#\/settings\/engines$/);
  await page.getByRole('button', { name: 'Return to pool setup' }).click();
  await expect(page).toHaveURL(/#\/models\/installed\/model$/);
  await expect(
    page
      .getByRole('dialog', { name: 'New pool', exact: true })
      .getByLabel('Name', { exact: true }),
  ).toHaveValue('Kept pool');
  expect(fixture.writes.some((w) => w.path === '/api/deployment-sets')).toBe(
    false,
  );
});

test('canceling pool creation returns to the existing deployment draft', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  fixture.registry.deployments = [];
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  const dialog = dialogOf(page);
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Keep this draft');
  await dialog.getByText('Runtime settings', { exact: true }).click();
  await dialog
    .getByRole('button', { name: 'Create a pool', exact: true })
    .click();
  await expect(dialog.getByText('New pool', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog.getByText('Set up model', { exact: true })).toBeVisible();
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue(
    'Keep this draft',
  );
  expect(fixture.writes.some((w) => w.path === '/api/deployment-sets')).toBe(
    false,
  );
});

test('The model wizard allows explicit pool selection in runtime settings', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  // Step 0 (Choose model) is pre-filled; advance to Review setup.
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByLabel('Name', { exact: true })).toBeVisible();
  await dialog.getByText('Runtime settings', { exact: true }).click();
  await expect(dialog.getByLabel('Pool', { exact: true })).toBeVisible();
  // No inline pool fields: the old "Pool name" / "Serving port" fields are
  // gone; the wizard joins an existing pool instead.
  await expect(dialog.getByLabel('Pool name', { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel('Serving port', { exact: true })).toHaveCount(
    0,
  );
  await expect(dialog.getByText('New pool…', { exact: true })).toHaveCount(0);
  // Selecting the existing pool verifies it is offered (selectOption throws
  // if the option is absent) and advances the flow.
  await dialog.getByLabel('Pool', { exact: true }).selectOption('pool:pool');
  await dialog.getByLabel('Name', { exact: true }).fill('Joining Member');
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(
    dialog.getByRole('button', {
      name: 'Make available and load',
      exact: true,
    }),
  ).toBeVisible();
});

test('default setup saves a joined member, inherits pool policy, and waits for the load job', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  const dialog = dialogOf(page);
  // Step 0 -> Review setup (model is pre-filled).
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Writing Assistant');
  // The sole compatible unloaded pool is already selected.
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click();
  // Step 2 (Make available): save + launch review + load.
  await dialog
    .getByRole('button', { name: 'Make available and load', exact: true })
    .click();
  await dialog.getByRole('button', { name: 'Load', exact: true }).click();
  await expect
    .poll(() => fixture.registry.jobs.some((job) => job.name === 'Load model'))
    .toBe(true);
  await expect(
    dialog.getByText('Writing Assistant is loaded and available', {
      exact: true,
    }),
  ).toHaveCount(0);
  const saved = fixture.writes.find((write) => {
    return write.path.startsWith('/api/model-setups');
  })?.body;
  expect(saved).toMatchObject({
    pool_id: 'pool',
    runtime_id: 'engine',
    gpu: 0,
    port: null,
    name: 'Writing Assistant',
    artifact_id: 'model',
    identifier_mode: 'generated',
    runtime_assignment: 'automatic',
    // Policy inherited from the joined "Example pool".
    residency: 'on-demand',
    priority: 50,
    idle_timeout: 300,
    allow_eviction: false,
    queue_timeout: 300,
    enabled: true,
  });
  fixture.registry.jobs = fixture.registry.jobs.map((job) =>
    job.name === 'Load model' ? { ...job, state: 'SUCCEEDED' } : job,
  );
  await expect(
    dialog.getByText('Writing Assistant is loaded and available', {
      exact: true,
    }),
  ).toBeVisible();
  expect(
    fixture.writes.some((write) => write.path.includes('completions')),
  ).toBe(false);
});

test('empty-library acquisition detour retains setup intent', async ({
  page,
  fixture,
}) => {
  fixture.registry.models = [];
  await page.goto('/#/deployments');
  await pageHead(page)
    .getByRole('button', { name: 'Set up model', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Add your first model' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Discover models', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/models\/discover$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Return to setup', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Add your first model' }),
  ).toBeVisible();
});
