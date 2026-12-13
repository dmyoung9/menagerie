import { test, expect } from './fixtures';

const pin = 'a'.repeat(40);
const url = (repo: string) =>
  `https://huggingface.co/${repo}/blob/${pin}/README.md`;

test('Suggest selects a pinned compatible file and never downloads or replaces a user selection', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({
      json: {
        repo: 'fixture/setup-quant',
        revision: pin,
        files: ['fixture-Q4_K_M.gguf', 'fixture-Q5_K_M.gguf'].map((name) => ({
          name,
          size: 1024 * 1024 * 1024,
          status: 'not_downloaded',
        })),
        groups: ['fixture-Q4_K_M.gguf', 'fixture-Q5_K_M.gguf'].map((name) => ({
          id: name,
          name,
          kind: 'standalone',
          required: [name],
          complete: true,
          local_status: { [name]: 'not_downloaded' },
          downloaded_count: 0,
          failed_count: 0,
          downloading_count: 0,
        })),
      },
    }),
  );
  await page.route('**/api/setup-suggestions/card?*', (route) => {
    const request = route.request();
    expect(request.method()).toBe('POST');
    const query = new URL(request.url()).searchParams;
    expect(query.get('revision')).toBe(pin);
    return route.fulfill({
      json: {
        method: 'local-model',
        helper: 'ready',
        download_bytes: 105454432,
        hints: [
          {
            key: 'quant',
            value: 'Q4_K_M',
            quote: 'Recommended quant: Q4_K_M.',
            source_url: url('fixture/setup-quant'),
          },
        ],
      },
    });
  });
  await page.goto('/#/models/repo/fixture/setup-quant?revision=' + pin);
  const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
  const q4 = page.getByRole('checkbox', {
    name: 'Select fixture-Q4_K_M.gguf',
    exact: true,
  });
  const q5 = page.getByRole('checkbox', {
    name: 'Select fixture-Q5_K_M.gguf',
    exact: true,
  });
  await suggest.click();
  await expect(q4).toBeChecked();
  await expect(q5).not.toBeChecked();
  const why = page.getByRole('button', {
    name: 'Why this suggestion for Quantization',
    exact: true,
  });
  await why.click();
  const sheet = page.getByRole('dialog', { name: 'Why this suggestion?' });
  await expect(sheet).toContainText('Recommended quant: Q4_K_M.');
  await expect(
    sheet.getByRole('link', { name: 'Open pinned model card' }),
  ).toHaveAttribute('href', url('fixture/setup-quant'));
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await q4.uncheck();
  await q5.check();
  await suggest.click();
  await expect(why).toBeVisible();
  await expect(q5).toBeChecked();
  await expect(q4).not.toBeChecked();
  await expect(
    page.getByRole('button', { name: 'Download selected' }),
  ).toBeEnabled();
  expect(
    fixture.writes.filter((w) => w.path === '/api/downloads/files'),
  ).toHaveLength(0);
});

test('deployment Suggest adds an unsaved supported override and preserves a manual setting', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].repo = 'fixture/model';
  fixture.registry.models[0].source_revision = pin;
  fixture.registry.runtimes[0].capabilities!.schema!.temp = {
    type: 'number',
    label: 'Temperature',
    min: 0,
    max: 2,
  };
  await page.route('**/api/setup-suggestions/card?*', (route) =>
    route.fulfill({
      json: {
        method: 'rules',
        helper: 'needs-runtime',
        download_bytes: 105454432,
        hints: [
          {
            key: 'temp',
            value: 0.6,
            quote: 'Recommended temperature: 0.6.',
            source_url: url('fixture/model'),
          },
        ],
      },
    }),
  );
  await page.goto('/#/deployments/idle/configuration');
  const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
  const field = page.getByRole('spinbutton', {
    name: 'Temperature',
    exact: true,
  });
  const generation = page.getByRole('region', { name: 'Generation' });
  const setupField = generation.locator('.setup-field').filter({ has: field });
  await expect(field).toBeVisible();
  await suggest.click();
  await expect(setupField).toHaveAttribute('data-setup-applied', 'true');
  await expect(field).toHaveValue('0.6');
  expect(
    fixture.writes.filter((w) => w.path.startsWith('/api/model-setups')),
  ).toHaveLength(0);
  await generation
    .getByRole('button', { name: 'Use engine default for Temperature' })
    .click();
  await expect(setupField).not.toHaveAttribute('data-setup-applied', 'true');
  await suggest.click();
  await expect(
    generation.getByRole('button', {
      name: 'Why this suggestion for Temperature',
    }),
  ).toBeVisible();
  await expect(field).toHaveValue('');
});

test('quick deployment keeps manual values when opened in the full setup draft', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].repo = 'fixture/model';
  fixture.registry.models[0].source_revision = pin;
  fixture.registry.runtimes[0].capabilities!.schema!.temp = {
    type: 'number',
    label: 'Temperature',
    min: 0,
    max: 2,
  };
  await page.route('**/api/setup-suggestions/card?*', (route) =>
    route.fulfill({
      json: {
        method: 'rules',
        helper: 'ready',
        download_bytes: 105454432,
        hints: [
          {
            key: 'context',
            value: 4096,
            quote: 'Recommended context size: 4096.',
            source_url: url('fixture/model'),
          },
          {
            key: 'temp',
            value: 0.6,
            quote: 'Recommended temperature: 0.6.',
            source_url: url('fixture/model'),
          },
        ],
      },
    }),
  );
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  const quick = page.getByRole('dialog', { name: 'Deploy model', exact: true });
  await quick.getByRole('button', { name: 'Suggest', exact: true }).click();
  const context = quick.getByLabel('Context per request', { exact: true });
  await expect(context).toHaveValue('4096');
  await context.fill('2048');
  await expect(context).toHaveValue('2048');
  await quick.getByRole('button', { name: 'Suggest', exact: true }).click();
  await expect(context).toHaveValue('2048');
  await expect(
    quick.getByRole('button', {
      name: 'Why this suggestion for Context per request',
    }),
  ).toBeVisible();
  await quick
    .getByRole('button', { name: 'Customize deployment', exact: true })
    .click();
  const editor = page.getByRole('region', { name: 'Configure deployment' });
  await editor.getByRole('button', { name: 'Suggest', exact: true }).click();
  await editor.getByRole('button', { name: 'Generation', exact: true }).click();
  await expect(
    editor.getByRole('spinbutton', { name: 'Temperature', exact: true }),
  ).toHaveValue('0.6');
  await editor
    .getByRole('button', { name: 'Hardware & context', exact: true })
    .click();
  await expect(
    editor.getByLabel('Context per request', { exact: true }),
  ).toHaveValue('2048');
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/serving-deployments' ||
        w.path.startsWith('/api/model-setups'),
    ),
  ).toBe(false);
});
