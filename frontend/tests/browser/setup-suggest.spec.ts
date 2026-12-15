import { test, expect } from './fixtures';

const pin = 'a'.repeat(40);
const url = (repo: string) =>
  `https://huggingface.co/${repo}/blob/${pin}/README.md`;

test('choosing an installed helper is explicit and a cited recipe remains a draft choice', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const model = fixture.registry.models[0];
  model.repo = 'fixture/model';
  model.source_revision = pin;
  fixture.registry.runtimes[0].capabilities!.schema!.temp = {
    type: 'number',
    label: 'Temperature',
    min: 0,
    max: 2,
  };
  const requested: string[] = [];
  await page.route('**/api/setup-suggestions/card?*', (route) => {
    const helper = new URL(route.request().url()).searchParams.get('helper')!;
    requested.push(helper);
    const selected = helper === 'nuextract';
    return route.fulfill({
      json: {
        method: selected ? 'local-model' : 'rules',
        helper: 'ready',
        download_bytes: 100,
        hints: [],
        choices: [
          {
            id: 'nuextract',
            label: 'NuExtract3',
            status: 'ready',
            download_bytes: 2000,
            ram_mib: 6144,
          },
        ],
        ...(selected
          ? {
              interpretation: 'selected',
              profiles: [
                {
                  label: 'Thinking · general',
                  recommended: true,
                  hints: [
                    {
                      key: 'temp',
                      value: 0.6,
                      quote: 'General tasks: temperature=0.6',
                      source_url: url('fixture/model'),
                    },
                  ],
                },
              ],
            }
          : {}),
      },
    });
  });
  await page.goto('/#/deployments/idle/configuration');
  const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
  await suggest.click();
  await page.getByRole('button', { name: 'Local helper setup' }).click();
  await page.getByRole('button', { name: 'Use helper', exact: true }).click();
  await suggest.click();
  const temperature = page.getByRole('spinbutton', {
    name: 'Temperature',
    exact: true,
  });
  await expect(temperature).toHaveValue('');
  await page.getByRole('button', { name: 'Publisher presets' }).click();
  await expect(page.getByText(/Local helper pick/)).toBeVisible();
  await page
    .getByRole('button', { name: 'Use Thinking · general preset' })
    .click();
  await expect(temperature).toHaveValue('0.6');
  expect(requested).toEqual(['smol', 'nuextract']);
  expect(
    fixture.writes.filter(
      (w) =>
        w.path.startsWith('/api/setup-suggestions/helper') ||
        w.path.startsWith('/api/model-setups'),
    ),
  ).toHaveLength(0);
});

test('publisher limits and reasoning variants require a choice and survive into the new deployment', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  model.repo = 'fixture/model';
  model.source_revision = pin;
  await page.route('**/api/setup-suggestions/card?*', (route) =>
    route.fulfill({
      json: {
        method: 'rules',
        helper: 'needs-runtime',
        download_bytes: 100,
        hints: [],
        guidance: [
          ['ceiling', 262144],
          ['output', 16384],
          ['efforts', 'xhigh,medium'],
        ].map(([key, value]) => ({
          key,
          value,
          quote: `Publisher: ${value}`,
          source_url: url('fixture/model'),
        })),
      },
    }),
  );
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await page.getByRole('button', { name: 'Customize deployment' }).click();
  const editor = page.getByRole('region', { name: 'Configure deployment' });
  await editor.getByRole('button', { name: 'Suggest', exact: true }).click();
  const review = editor.getByRole('region', { name: 'Deployment suggestions' });
  await expect(review).toContainText('262144');
  await review.getByRole('button', { name: 'Try 32768 per request' }).click();
  await review.getByRole('button', { name: 'Use output limit' }).click();
  await review.getByRole('button', { name: 'Use publisher variants' }).click();
  expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
    false,
  );
  await editor
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  await expect
    .poll(
      () => fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
    )
    .toMatchObject({
      config: { 'ctx-size': 32768 },
      catalog: {
        model: { limit: { output: 16384 } },
        reasoning: {
          presets: expect.arrayContaining([
            expect.objectContaining({ id: 'low', enabled: false }),
            expect.objectContaining({ id: 'medium', enabled: true }),
            expect.objectContaining({ id: 'xhigh', enabled: false }),
          ]),
        },
      },
    });
});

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
  const fit = page
    .getByRole('row')
    .filter({ has: q4 })
    .locator('[title^="Likely GPU fit"]');
  await expect(fit).toBeVisible();
  const before = await fit.evaluate((el) => el.getBoundingClientRect().width);
  await suggest.click();
  await expect(q4).toBeChecked();
  await expect
    .poll(async () => {
      const after = await fit.evaluate(
        (el) => el.getBoundingClientRect().width,
      );
      return Math.abs(after - before);
    })
    .toBeLessThan(1);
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
        profiles: [
          {
            label: 'Non-thinking',
            hints: [
              {
                key: 'temp',
                value: 0.7,
                quote: 'Non-thinking Mode: temperature=0.7',
                source_url: url('fixture/model'),
              },
            ],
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
  await quick
    .getByRole('button', { name: 'Publisher presets', exact: true })
    .click();
  const presets = page.getByRole('dialog', {
    name: 'Publisher sampling presets',
  });
  await expect(presets).toContainText('Open Customize deployment');
  await expect(
    presets.getByRole('button', { name: /Use .* preset/ }),
  ).toHaveCount(0);
  await presets.getByRole('button', { name: 'Close', exact: true }).click();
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
    .getByRole('button', { name: 'Publisher presets', exact: true })
    .click();
  await presets
    .getByRole('button', { name: 'Use Non-thinking preset', exact: true })
    .click();
  await expect(
    editor.getByRole('spinbutton', { name: 'Temperature', exact: true }),
  ).toHaveValue('0.7');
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

test('publisher sampling applies only after choosing a mode and switches cleanly', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].repo = 'fixture/model';
  fixture.registry.models[0].source_revision = pin;
  const schema = fixture.registry.runtimes[0].capabilities!.schema!;
  for (const [key, label] of [
    ['temp', 'Temperature'],
    ['top-p', 'Top P'],
    ['repeat-penalty', 'Repetition penalty'],
  ]) {
    schema[key] = { type: 'number', label, min: 0, max: 2 };
  }
  schema['top-k'] = { type: 'integer', label: 'Top K', min: 0, max: 100 };
  const cite = (key: string, value: number, quote: string) => ({
    key,
    value,
    quote,
    source_url: url('fixture/model'),
  });
  await page.setViewportSize({ width: 390, height: 840 });
  await page.route('**/api/setup-suggestions/card?*', (route) =>
    route.fulfill({
      json: {
        method: 'rules',
        helper: 'ready',
        download_bytes: 105454432,
        hints: [
          cite('repeat-penalty', 1.1, 'Recommended repetition penalty: 1.1.'),
        ],
        profiles: [
          {
            label: 'Thinking',
            hints: [
              cite('temp', 1, 'Thinking Mode: temperature=1'),
              cite('top-p', 0.95, 'Thinking Mode: top_p=0.95'),
              cite('top-k', 20, 'Thinking Mode: top_k=20'),
              cite('repeat-penalty', 1.2, 'Thinking Mode: repeat penalty=1.2'),
            ],
          },
          {
            label: 'Non-thinking',
            hints: [
              cite('temp', 0.7, 'Non-thinking Mode: temperature=0.7'),
              cite('top-p', 0.8, 'Non-thinking Mode: top_p=0.8'),
            ],
          },
          {
            label: 'Speech output',
            hints: [cite('temp', 0.4, 'Speech output: audio temperature=0.4')],
          },
        ],
      },
    }),
  );
  await page.goto('/#/deployments/idle/configuration');
  const generation = page.getByRole('region', { name: 'Generation' });
  await generation
    .locator('summary')
    .filter({ hasText: 'Advanced sampling' })
    .click();
  const field = (name: string) =>
    generation.getByRole('spinbutton', { name, exact: true });
  const temperature = field('Temperature');
  const topP = field('Top P');
  const topK = field('Top K');
  const repeat = field('Repetition penalty');
  const original = await temperature.inputValue();

  const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
  const presets = page.getByRole('button', {
    name: 'Publisher presets',
    exact: true,
  });
  const dialog = page.getByRole('dialog', {
    name: 'Publisher sampling presets',
  });
  await suggest.click();
  await expect(repeat).toHaveValue('1.1');
  await presets.click();
  await expect(dialog).toContainText(
    'This does not switch reasoning or output mode.',
  );
  await expect(
    dialog.getByRole('button', { name: 'Use Speech output preset' }),
  ).toBeDisabled();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(temperature).toHaveValue(original);
  await expect(topP).toHaveCount(0);

  await presets.click();
  await dialog
    .getByRole('button', { name: 'Use Thinking preset', exact: true })
    .click();
  await expect(temperature).toHaveValue('1');
  await expect(topP).toHaveValue('0.95');
  await topP.fill('0.85');
  await expect(topP).toHaveValue('0.85');
  await topP.blur();
  await expect(topP).toHaveValue('0.85');
  await expect(topK).toHaveValue('20');
  await expect(repeat).toHaveValue('1.2');
  await expect(
    page.getByText('Selected preset: Thinking', { exact: true }),
  ).toBeVisible();
  await suggest.click();
  await expect(temperature).toHaveValue('1');
  await expect(repeat).toHaveValue('1.2');

  await presets.click();
  await dialog
    .getByRole('button', { name: 'Use Non-thinking preset', exact: true })
    .click();
  await expect(temperature).toHaveValue('0.7');
  await expect(topP).toHaveValue('0.85');
  await expect(topK).toHaveCount(0);
  await expect(repeat).toHaveValue('1.1');
  await expect(
    page.getByText('Selected preset: Non-thinking', { exact: true }),
  ).toBeVisible();
  expect(
    fixture.writes.filter((w) => w.path.startsWith('/api/model-setups')),
  ).toHaveLength(0);
  await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
  await expect
    .poll(
      () =>
        fixture.writes.find((w) => w.path.startsWith('/api/model-setups'))
          ?.body,
    )
    .toMatchObject({
      config: { temp: 0.7, 'top-p': 0.85, 'repeat-penalty': 1.1 },
    });
  const saved = fixture.writes.find((w) =>
    w.path.startsWith('/api/model-setups'),
  )?.body;
  expect(saved).not.toHaveProperty('config.top-k');
});
