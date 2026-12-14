import { pickOption } from './pick-option';
import { test, expect } from './fixtures';
import { deploymentDraft } from '../../src/contracts';
import type { ParameterPresentation } from '../../src/types';

const presentation: ParameterPresentation = {
  category: 'resources-context',
  owner: 'model-deployment',
  inheritable: true,
  automatic_value: 0,
  request_overridable: false,
  provenance: 'adapter',
};

test('pins a measured context in the same row and saves without applying a reload', async ({
  page,
  fixture,
}) => {
  const row = fixture.registry.deployments.find((item) => item.id === 'idle')!;
  row.config = { parallel: 1 };
  row.profile_snapshot = { ...row.profile_snapshot!, config: row.config };
  fixture.registry.runtimes[0].capabilities!.schema!['ctx-size'] = {
    type: 'integer',
    min: 0,
    max: 262144,
    presentation,
  };
  await page.route('**/api/deployments/idle/effective-settings', (route) =>
    route.fulfill({
      json: {
        revision: row.revision,
        context: { value: 131072, state: 'last', pin: true },
      },
    }),
  );
  await page.goto('/#/deployments/idle/configuration');
  const context = page.locator('[data-setting="ctx-size"]');
  await expect(context).toContainText('131,072');
  await expect(context).toContainText('Auto · Last run');
  await context.getByRole('button', { name: 'Pin Context capacity' }).click();
  await expect(context.getByText('Override', { exact: true })).toHaveCount(0);
  await expect(
    context.getByRole('button', { name: 'Remove Context capacity override' }),
  ).toHaveAttribute('title', 'Use default for Context capacity');
  await expect(context.getByText('131,072', { exact: true })).toHaveCount(1);
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect
    .poll(() =>
      fixture.writes.some(
        (write) => write.path === '/api/model-setups?expected=1',
      ),
    )
    .toBe(true);
  const saved = fixture.writes.find(
    (w) => w.path === '/api/model-setups?expected=1',
  )!;
  expect(deploymentDraft(saved.body).config['ctx-size']).toBe(131072);
  expect(fixture.writes.some((w) => w.path.endsWith('/request-apply'))).toBe(
    false,
  );
});

test('uses presets with exact context input, a temperature slider and a flag dropdown', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
    'ctx-size': { type: 'integer', min: 0, max: 262144, presentation },
    temp: { type: 'number', min: 0, max: 2, engine_default: 0.8 },
    'flash-attn': { type: 'enum', choices: ['auto', 'on', 'off'] },
  });
  await page.route('**/api/deployments/idle/effective-settings', (route) =>
    route.fulfill({
      json: { revision: 1, context: null },
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/deployments/idle/configuration');
  await page.getByRole('button', { name: 'Edit Context capacity' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '128K', exact: true }).click();
  await expect(dialog.getByRole('spinbutton')).toHaveValue('131072');
  await expect(dialog.getByRole('slider')).toHaveCount(0);
  await dialog.getByRole('spinbutton').fill('65537');
  await dialog.getByRole('button', { name: 'Set override' }).click();
  await expect(page.locator('[data-setting="ctx-size"]')).toContainText(
    '65,537',
  );
  await page.getByRole('button', { name: 'Edit Temperature' }).click();
  await expect(
    dialog.getByRole('slider', { name: 'Temperature range' }),
  ).toBeVisible();
  await dialog.getByRole('spinbutton').fill('0.61');
  await dialog.getByRole('button', { name: 'Set override' }).click();
  await expect(page.locator('[data-setting="temp"]')).toContainText('0.61');
  await page.getByRole('button', { name: 'Edit Temperature' }).click();
  await dialog.getByRole('button', { name: 'Use default' }).click();
  await expect(page.locator('[data-setting="temp"]')).toContainText('Default');
  await page
    .getByRole('button', { name: 'Add Hardware and context override' })
    .click();
  await dialog.getByRole('button', { name: /Flash attention/ }).click();
  await expect(dialog.getByLabel('Value', { exact: true })).toBeVisible();
  await pickOption(dialog.getByLabel('Value', { exact: true }), {
    label: 'on',
  });
  await dialog.getByRole('button', { name: 'Set override' }).click();
  await expect(page.locator('[data-setting="flash-attn"]')).toContainText('on');
  expect(
    fixture.writes.some((w) => w.path.startsWith('/api/model-setups')),
  ).toBe(false);
});

for (const width of [1440, 390]) {
  test(`override picker stays in one responsive drawer and supports direct removal at ${width}px`, async ({
    page,
    fixture,
  }) => {
    Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
      'ctx-size': { type: 'integer', min: 0, max: 262144, presentation },
      'split-mode': {
        type: 'string',
        label: 'Device split mode',
        choices: ['layer', 'row'],
        description: 'How to distribute work across multiple GPUs.',
      },
      'cache-type-k': {
        type: 'string',
        label: 'Key cache format',
        choices: ['f16', 'q4_0'],
      },
    });
    const initial = fixture.registry.deployments.find(
      (row) => row.id === 'idle',
    )!;
    const config = { ...initial.config, 'cache-type-k': 'q4_0' };
    initial.config = config;
    initial.profile_snapshot = { ...initial.profile_snapshot!, config };
    await page.route('**/api/deployments/idle/effective-settings', (route) =>
      route.fulfill({ json: { revision: 1, context: null } }),
    );
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/#/deployments/idle/configuration');
    const card = page.getByRole('region', { name: 'Resources & context' });
    const add = card
      .locator('[data-slot="card-header"]')
      .getByRole('button', { name: 'Add Hardware and context override' });
    await expect(add).toBeVisible();
    await expect(card.getByText('Advanced placement & memory')).toHaveCount(0);
    await card
      .getByRole('button', { name: 'Remove Key cache format override' })
      .click();
    await expect(card.locator('[data-setting="cache-type-k"]')).toHaveCount(0);

    await add.click();
    const drawer = page.getByRole('dialog');
    const direction = width > 767 ? 'right' : 'down';
    await expect(drawer).toHaveAttribute('data-swipe-direction', direction);
    await drawer
      .getByRole('textbox', { name: 'Find a setting' })
      .fill('distribute work');
    await drawer
      .getByRole('button', { name: 'Choose Device split mode' })
      .click();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(drawer).toHaveAttribute('data-swipe-direction', direction);
    await expect(card.locator('[data-setting="split-mode"]')).toHaveCount(0);
    await drawer.getByRole('button', { name: 'All settings' }).click();
    await expect(
      drawer.getByRole('textbox', { name: 'Find a setting' }),
    ).toBeVisible();
    await drawer
      .getByRole('button', { name: 'Choose Device split mode' })
      .click();
    await pickOption(drawer.getByLabel('Value', { exact: true }), {
      label: 'layer',
    });
    await drawer.getByRole('button', { name: 'Set override' }).click();
    await expect(drawer).toBeHidden();
    const row = card.locator('[data-setting="split-mode"]');
    await expect(row).toContainText('layer');
    await expect(
      row.getByRole('button', { name: 'Edit Device split mode' }),
    ).toBeVisible();
    expect(
      fixture.writes.some((record) =>
        record.path.startsWith('/api/model-setups'),
      ),
    ).toBe(false);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
  });
}
