import { pickOption } from './pick-option';
import { test, expect, openAdvanced, openIdentity, openCard } from './fixtures';
import AxeBuilder from '@axe-core/playwright';
import { deploymentDraft } from '../../src/contracts';

for (const width of [1440, 576, 320]) {
  test(`open configuration groups preserve tuning and capabilities at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const engine = fixture.registry.runtimes[0];
    engine.capabilities!.schema = {
      ...engine.capabilities!.schema,
      mmproj: { type: 'string', label: 'Multimodal projector path' },
      'spec-type': { type: 'string', label: 'Speculative decoding type (MTP)' },
      'spec-draft-model': { type: 'string', label: 'MTP / draft model path' },
      'spec-draft-n-max': {
        type: 'integer',
        min: 1,
        max: 32,
        engine_default: 3,
        label: 'Maximum draft tokens',
      },
      'spec-draft-n-min': {
        type: 'integer',
        min: 0,
        max: 32,
        engine_default: 0,
        label: 'Minimum draft tokens',
      },
      'n-cpu-moe': {
        type: 'integer',
        min: 0,
        max: 64,
        label: 'MoE expert layers on CPU',
      },
      'cache-type-k': {
        type: 'enum',
        choices: ['f16', 'q8_0'],
        label: 'K cache',
      },
      'reasoning-budget': {
        type: 'integer',
        min: -1,
        max: 1048576,
        label: 'Default reasoning budget',
      },
      ...Object.fromEntries(
        [
          'temp',
          'top-p',
          'top-k',
          'min-p',
          'presence-penalty',
          'repeat-penalty',
        ].map((key) => [
          key,
          {
            type: key === 'top-k' ? 'integer' : 'number',
            min: 0,
            max: key === 'top-k' ? 100 : 2,
            label: key,
          },
        ]),
      ),
    };
    const idle = fixture.registry.deployments.find((d) => d.id === 'idle')!;
    idle.profile_snapshot!.config.extension = 'preserved';
    fixture.registry.models[0].metadata = {
      ...fixture.registry.models[0].metadata,
      'example.block_count': 32,
      'example.nextn_predict_layers': 1,
      projector: {
        name: 'example-mmproj.gguf',
        path: '/models/example-mmproj.gguf',
      },
    };
    await page.route('**/api/models/model/engine-recommendation', (route) =>
      route.fulfill({
        json: {
          engine: 'prism',
          reason:
            'This ternary artifact needs specialized kernels; use the Prism build rather than stock llama.cpp.',
        },
      }),
    );
    await page.goto('/#/deployments/idle/configuration');
    const config = page.locator('form.configuration-editor');
    await openAdvanced(page);
    await openIdentity(page);
    await openCard(page, 'model');
    await openCard(page, 'generation');
    await openCard(page, 'diagnostics');
    // Members inherit the pool's availability, which the pool owns; the member
    // editor no longer shows an Availability card.
    await expect(
      config.getByRole('heading', { name: 'Availability', exact: true }),
    ).toHaveCount(0);
    for (const title of [
      'Identity',
      'Model & runtime',
      'Resources & context',
      'Generation',
    ]) {
      await expect(
        config.getByRole('heading', { name: title, exact: true }),
      ).toBeVisible();
    }
    for (const title of [
      'Advanced placement & memory',
      'Capabilities, tuning & model details',
      'Runtime options (JSON)',
      'Engine arguments',
      'Client capabilities (JSON)',
    ])
      await expect(config.getByText(title, { exact: true })).toBeVisible();
    await expect(page.getByText('Model metadata', { exact: true })).toHaveCount(
      0,
    );
    await expect(config.getByText(/^Effective:/)).toHaveCount(0);
    await expect(
      config.getByText(
        'Deployment override, then model default, then engine default.',
        { exact: true },
      ),
    ).toHaveCount(0);
    await expect(
      config.getByText(/This ternary artifact needs specialized kernels/),
    ).toHaveCount(0);
    const model = config.locator('[data-settings-section="model"]');
    const engineField = model.locator('[data-slot="field"]').filter({
      has: page.getByRole('button', { name: 'Engine', exact: true }),
    });
    await expect(
      engineField.getByRole('button', {
        name: 'Install an engine',
        exact: true,
      }),
    ).toBeVisible();
    const multimodal = model.getByRole('group', {
      name: 'Multimodal',
      exact: true,
    });
    const mtp = model.getByRole('group', { name: 'MTP', exact: true });
    await expect(
      multimodal.getByRole('button', { name: 'Projector', exact: true }),
    ).toBeVisible();
    await expect(
      multimodal.getByLabel('Speculative decoding type (MTP)', { exact: true }),
    ).toHaveCount(0);
    await expect(
      mtp.getByRole('button', { name: 'MTP head', exact: true }),
    ).toBeVisible();
    await expect(
      mtp.getByLabel('Multimodal projector path', { exact: true }),
    ).toHaveCount(0);
    await expect(
      multimodal.getByRole('button', {
        name: 'Choose another file',
        exact: true,
      }),
    ).toBeVisible();
    await pickOption(
      multimodal.getByRole('button', { name: 'Projector', exact: true }),
      '/models/example-mmproj.gguf',
    );
    await expect(
      multimodal.getByRole('button', { name: 'Projector', exact: true }),
    ).toHaveAttribute('data-value', '/models/example-mmproj.gguf');
    await expect(
      mtp.getByRole('button', { name: 'MTP head', exact: true }),
    ).toHaveAttribute('data-value', '');
    await expect(
      model.getByLabel('Maximum draft tokens', { exact: true }),
    ).toHaveValue('3');
    await expect(
      model.getByLabel('Minimum draft tokens', { exact: true }),
    ).toHaveValue('0');
    await expect(
      model.getByLabel('Maximum draft tokens', { exact: true }),
    ).toBeDisabled();
    await expect(
      model.getByRole('slider', {
        name: 'Maximum draft tokens range',
        exact: true,
      }),
    ).toBeDisabled();
    expect(
      await model
        .getByRole('button', { name: 'Install an engine', exact: true })
        .evaluate(
          (button) =>
            !!(
              button.compareDocumentPosition(
                button
                  .closest('[data-settings-section="model"]')!
                  .querySelector(
                    '[data-slot=option-picker-trigger][aria-label=Projector]',
                  )!,
              ) & Node.DOCUMENT_POSITION_FOLLOWING
            ),
        ),
    ).toBe(true);
    await expect(
      config.getByLabel('Default reasoning budget', { exact: true }),
    ).toHaveCount(0);
    const inputs = config
      .getByRole('group', {
        name: 'Input modalities',
        exact: true,
      })
      .first();
    const capabilities = config.getByRole('group', {
      name: 'Capabilities',
      exact: true,
    });
    await expect(inputs.getByRole('button')).toHaveCount(4);
    await expect(
      inputs.getByRole('button', { name: 'Tools', exact: true }),
    ).toHaveCount(0);
    await expect(
      inputs.getByRole('button', { name: 'Reasoning', exact: true }),
    ).toHaveCount(0);
    await expect(
      inputs.getByRole('button', { name: 'Text', exact: true }),
    ).toBeDisabled();
    await expect(
      inputs.getByRole('button', { name: 'Text', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await inputs.getByRole('button', { name: 'Images', exact: true }).click();
    await expect(
      inputs.getByRole('button', { name: 'Text', exact: true }),
    ).toBeEnabled();
    await inputs.getByRole('button', { name: 'Text', exact: true }).click();
    await expect(
      inputs.getByRole('button', { name: 'Images', exact: true }),
    ).toBeDisabled();
    await capabilities
      .getByRole('button', { name: 'Tools', exact: true })
      .click();
    await capabilities
      .getByRole('button', { name: 'Reasoning', exact: true })
      .click();
    await expect(
      config.getByLabel('Default reasoning budget', { exact: true }),
    ).toHaveCount(0);
    await config
      .getByRole('button', { name: 'Add generation flags', exact: true })
      .click();
    const picker = page.getByRole('dialog', {
      name: 'Add generation flags',
      exact: true,
    });
    for (const key of [
      'top-p',
      'top-k',
      'min-p',
      'presence-penalty',
      'repeat-penalty',
      'Default reasoning budget',
    ])
      await picker.getByRole('checkbox', { name: key, exact: true }).check();
    await expect(
      picker.getByRole('button', { name: 'Add (6)', exact: true }),
    ).toBeInViewport();
    await picker.getByRole('button', { name: 'Add (6)', exact: true }).click();
    await expect(
      config.getByLabel('Default reasoning budget', { exact: true }),
    ).toBeVisible();
    await expect(
      inputs.getByRole('button', { name: 'Images', exact: true }),
    ).toBeDisabled();
    const outputs = config
      .getByRole('group', {
        name: 'Output modalities',
        exact: true,
      })
      .first();
    await outputs.getByRole('button', { name: 'Image', exact: true }).click();
    await outputs.getByRole('button', { name: 'Text', exact: true }).click();
    await expect(
      outputs.getByRole('button', { name: 'Image', exact: true }),
    ).toBeDisabled();
    for (const [key, value] of Object.entries({
      temp: '0.8',
      'top-p': '0.9',
      'top-k': '40',
      'min-p': '0.05',
      'presence-penalty': '0.2',
      'repeat-penalty': '1.1',
    })) {
      await config.getByLabel(key, { exact: true }).fill(value);
    }
    await pickOption(
      config.getByRole('button', { name: 'MTP head', exact: true }),
      'embedded',
    );
    await expect(
      config.getByLabel('MTP / draft model path', { exact: true }),
    ).toHaveCount(0);
    await config.getByLabel('Maximum draft tokens', { exact: true }).fill('4');
    await config
      .getByLabel('MoE expert layers on CPU', { exact: true })
      .fill('4');
    await config
      .getByLabel('Default reasoning budget', { exact: true })
      .fill('8192');
    await expect(
      page.getByRole('complementary', { name: 'Deployment resource preview' }),
    ).toContainText('GPU 0');
    const footer = config.locator('.configuration-save-bar');
    const padding = await footer.evaluate((el) => ({
      left: parseFloat(getComputedStyle(el).paddingLeft),
      right: parseFloat(getComputedStyle(el).paddingRight),
    }));
    expect(padding.left).toBeGreaterThanOrEqual(16);
    expect(padding.right).toBeGreaterThanOrEqual(16);
    if (width < 1200) {
      const memoryBox = (await config
        .locator('[data-settings-section="memory"]')
        .boundingBox())!;
      const resourceBox = (await config
        .getByRole('complementary', { name: 'Deployment resource preview' })
        .boundingBox())!;
      expect(
        resourceBox.y - memoryBox.y - memoryBox.height,
      ).toBeGreaterThanOrEqual(16);
    }
    await config
      .locator('[data-settings-section="model"]')
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`configuration-${width}.png`),
      fullPage: true,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(axe.violations).toEqual([]);
    await config
      .getByRole('button', { name: /^Apply(?: and Reload)?$/ })
      .click();
    await expect
      .poll(
        () =>
          fixture.writes.filter(
            (w) => w.path === '/api/model-setups?expected=1',
          ).length,
      )
      .toBe(1);
    const saved = deploymentDraft(
      fixture.writes.find((w) => w.path === '/api/model-setups?expected=1')!
        .body,
    );
    expect(saved.config).toMatchObject({
      'top-p': 0.9,
      'top-k': 40,
      'min-p': 0.05,
      'presence-penalty': 0.2,
      'repeat-penalty': 1.1,
      'spec-type': 'draft-mtp',
      'spec-draft-n-max': 4,
      'n-cpu-moe': 4,
      'reasoning-budget': 8192,
      extension: 'preserved',
      mmproj: '/models/example-mmproj.gguf',
    });
    expect(saved.catalog.model?.capabilities).toMatchObject({
      input: ['image'],
      output: ['image'],
      reasoning: { supported: true },
      tools: true,
    });
  });
}

test('template defaults stay quiet while missing selected templates remain actionable', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments.find((d) => d.id === 'idle')!.template_override =
    { source: 'custom', asset_id: 'missing-template' };
  await page.goto('/#/deployments/idle/configuration');
  const warning = page
    .getByRole('alert')
    .filter({ hasText: 'Selected template is unavailable.' });
  await expect(warning).toBeVisible();
  await pickOption(
    page.getByRole('button', { name: 'Chat template', exact: true }),
    'inherit-model',
  );
  await expect(warning).toHaveCount(0);
  await expect(page.getByText(/^Effective:/)).toHaveCount(0);
  await expect(
    page.getByText(
      'Deployment override, then model default, then engine default.',
      { exact: true },
    ),
  ).toHaveCount(0);
});

test('discard resets typed controls, invalid raw edits and the navigation guard', async ({
  page,
}) => {
  await page.goto('/#/deployments/idle/configuration');
  await openIdentity(page);
  await page.getByLabel('Display name', { exact: true }).fill('Changed');
  await openCard(page, 'diagnostics');
  await page
    .getByLabel('Runtime options (JSON)', { exact: true })
    .fill('{broken');
  await expect(
    page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }),
  ).toBeDisabled();
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await expect(page.getByLabel('Display name', { exact: true })).toHaveValue(
    'Example idle',
  );
  await expect(
    page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }),
  ).toBeEnabled();
  await page.getByRole('button', { name: 'Events', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
});

test('resource tooltips use allocation names and loaded configuration offers reload', async ({
  page,
}) => {
  await page.goto('/#/deployments/idle/configuration');
  const preview = page.getByRole('complementary', {
    name: 'Deployment resource preview',
  });
  await expect(preview).toContainText('GPU 0');
  await preview.locator('.recharts-bar-rectangle').first().hover();
  const tooltip = preview.locator('.recharts-tooltip-wrapper').first();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('Current use');
  await expect(tooltip).toContainText('GiB');
  await expect(tooltip).not.toContainText(/\bs\d+\b/);
  await page.goto('/#/deployments/ready/configuration');
  await expect(page.getByLabel('Display name', { exact: true })).toBeEnabled();
  await expect(
    page.getByRole('button', { name: 'Apply and Reload', exact: true }),
  ).toBeEnabled();
});

test('model rows show availability and keep settings and failure logs accessible', async ({
  page,
  fixture,
}) => {
  const idle = fixture.registry.deployments.find((d) => d.id === 'idle')!;
  idle.state = 'FAILED';
  idle.inflight = 2;
  await page.goto('/#/deployments');
  await expect(
    page.getByRole('columnheader', { name: 'Client access', exact: true }),
  ).toBeVisible();
  const row = page.getByRole('row').filter({
    has: page.getByRole('link', { name: 'Example idle', exact: true }),
  });
  await expect(row.getByRole('cell').nth(1)).toContainText('Listed');
  await expect(row.getByRole('cell').nth(2)).toHaveText('Load failed');
  // The failure log link now lives inside the member's Actions menu.
  await row.getByRole('button', { name: 'Actions for Example idle' }).click();
  const menu = page.getByRole('menu');
  await expect(
    menu.locator('a[href="#/deployments/idle/configuration"]'),
  ).toBeVisible();
  await expect(menu.locator('a[href="#/deployments/idle/logs"]')).toBeVisible();
  await expect(
    menu.getByRole('menuitem', {
      name: 'Remove Example idle from pool',
      exact: true,
    }),
  ).toHaveCount(0);
  // Members can't be duplicated; that action was removed from the row.
  await expect(
    menu.getByRole('menuitem', { name: 'Duplicate', exact: true }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Tabs follow member enablement, independently of pool state.
  await expect(
    page.getByRole('button', { name: 'Disabled (1)', exact: true }),
  ).toBeVisible();
  await row.getByRole('link', { name: 'Example idle', exact: true }).click();
  await expect(page).toHaveURL(/\/deployments\/idle$/);
});

test('capability evidence arriving does not move the modality controls', async ({
  page,
}) => {
  let releaseEvidence: () => void = () => {};
  const evidence = new Promise<void>((resolve) => {
    releaseEvidence = resolve;
  });
  await page.route('**/api/capabilities/preview', async (route) => {
    await evidence;
    await route.fulfill({
      json: {
        model: {},
        effective: {},
        recommendations: [],
        warnings: ['New capability evidence arrived'],
      },
    });
  });
  await page.goto('/#/deployments/idle/configuration');
  await openCard(page, 'model');
  const input = page
    .getByRole('group', { name: 'Input modalities', exact: true })
    .getByRole('button', { name: 'Images', exact: true });
  await expect(input).toBeVisible();
  const position = () =>
    input.evaluate(
      (button) =>
        button.getBoundingClientRect().top -
        button.closest('[data-card-advanced]')!.getBoundingClientRect().top,
    );
  const before = await position();
  releaseEvidence();
  await expect(page.getByText('New capability evidence arrived')).toBeVisible();
  expect(Math.abs((await position()) - before)).toBeLessThan(1);
  await input.click();
  await expect(input).toHaveAttribute('aria-pressed', 'true');
});
