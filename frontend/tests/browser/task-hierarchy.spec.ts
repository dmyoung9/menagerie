import { pickOption } from './pick-option';
import { test, expect } from './fixtures';

test('configured models and setup lead; runtime ownership is advanced', async ({
  page,
}) => {
  await page.goto('/#/deployments');
  await expect(
    page.locator('.page-head').getByRole('button', { name: 'Deploy model' }),
  ).toBeVisible();
  await expect(
    page.locator('.page-head').getByRole('button', { name: 'New runtime' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'New runtime', exact: true }),
  ).not.toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Example pool', exact: true }),
  ).not.toBeVisible();
  const card = page.getByRole('article', {
    name: 'Example ready',
    exact: true,
  });
  await expect(card).toBeVisible();
  await expect(
    card.getByRole('link', { name: 'Open Example pool' }),
  ).toBeVisible();
  await page.getByLabel('Search configured models').fill('no such model');
  await expect(
    page.getByText('No matching models', { exact: true }),
  ).toBeVisible();
  await page.getByText('Advanced: runtimes', { exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'New runtime', exact: true }),
  ).toBeVisible();
});

test('first model saves an inline owner without a pool creation detour or inference', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  fixture.registry.deployments = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await dialog.getByLabel('Deployment name').fill('First model');
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/model-setups' || w.path === '/api/deployment-sets',
    ),
  ).toBe(false);
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect(dialog).toBeHidden();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({
    name: 'First model',
    pool: { runtime_id: 'engine', port: 8120, idle_timeout: 300 },
    port: null,
  });
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/deployment-sets' ||
        w.path.includes('/start') ||
        w.path.includes('completions'),
    ),
  ).toBe(false);
});

test('a sole unloaded pool is reused without requiring a pool decision', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(dialog.getByLabel('Pool', { exact: true })).not.toBeVisible();
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({ pool_id: 'pool', gpu: 0 });
});

test('a loaded runtime is not interrupted or silently duplicated', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(
    dialog.getByText('A compatible runtime is running.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeDisabled();
  expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
    false,
  );
  const engine = dialog.getByLabel('Engine', { exact: true });
  await expect(engine).toBeVisible();
  await expect(engine).toHaveAttribute('data-value', '');
  await expect(
    dialog.getByRole('button', { name: 'Use a separate runtime' }),
  ).toHaveCount(0);
  await pickOption(engine, 'engine');
  await expect(
    dialog.getByRole('button', { name: 'Install another engine' }),
  ).toBeEnabled();
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({
    pool: { runtime_id: 'engine', port: 8120 },
  });
  expect(
    fixture.writes.some(
      (w) => w.path.includes('/stop') || w.path.includes('/start'),
    ),
  ).toBe(false);
});

test('engine install and selection stay in the model deployment flow', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  const alternate = {
    ...fixture.registry.runtimes[0],
    id: 'alternate',
    name: 'Alternate llama.cpp build',
  };
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await dialog.getByLabel('Deployment name').fill('Separate engine deployment');
  await expect(dialog.getByLabel('Engine', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Install another engine' }).click();
  await expect(page).toHaveURL(/#\/engines\/discover$/);
  // Emulate a compatible engine appearing, without installing anything.
  fixture.registry.runtimes.push(alternate);
  await page.getByRole('button', { name: 'Return to deployment' }).click();
  await expect(dialog.getByLabel('Deployment name')).toHaveValue(
    'Separate engine deployment',
  );
  const engine = dialog.getByLabel('Engine', { exact: true });
  await expect(engine).toHaveAttribute('data-value', '');
  const deploy = dialog.getByRole('button', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(deploy).toBeDisabled();
  await pickOption(engine, 'alternate');
  await expect(deploy).toBeEnabled();
  await deploy.click();
  expect(
    fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
  ).toMatchObject({
    runtime_id: 'alternate',
    pool: { runtime_id: 'alternate' },
  });
  expect(
    fixture.writes.some((w) => /\/(start|stop|unload)$/.test(w.path)),
  ).toBe(false);
});

test('model engine-installation detour returns directly to the preserved model draft', async ({
  page,
  fixture,
}) => {
  const engine = fixture.registry.runtimes[0];
  fixture.registry.runtimes = [];
  fixture.sets = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Deploy model',
    exact: true,
  });
  await expect(dialog).toHaveAttribute('data-swipe-direction', 'right');
  await expect(dialog.getByText('This model needs an engine')).toBeVisible();
  await expect(
    dialog.getByRole('checkbox', { name: 'Available to clients' }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Install engine', exact: true }),
  ).toBeEnabled();
  await dialog
    .getByLabel('Deployment name', { exact: true })
    .fill('Retained model');
  await dialog
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/engines\/discover$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Simulate completed installation; no installer or external service is used.
  fixture.registry.runtimes = [engine];
  await page
    .getByRole('button', { name: 'Return to deployment', exact: true })
    .click();
  await expect(
    dialog.getByLabel('Deployment name', { exact: true }),
  ).toHaveValue('Retained model');
  await expect(
    dialog.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  expect(
    fixture.writes.some(
      (w) =>
        w.path === '/api/deployment-sets' || w.path === '/api/model-setups',
    ),
  ).toBe(false);
});

test('new deployment has a direct client handoff with the right model selected', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const form = page.getByRole('dialog', { name: 'Deploy model', exact: true });
  await form.getByLabel('Deployment name').fill('Connection test');
  await expect(
    form.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  await form.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(form).toBeHidden();
  const row = fixture.registry.deployments.find(
    (d) => d.name === 'Connection test',
  )!;
  await expect(page).toHaveURL(new RegExp('/deployments/' + row.id));
  await page
    .getByRole('button', { name: 'Connect this model', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Connections' }),
  ).toBeVisible();
  await expect(page.getByLabel('Model ID', { exact: true })).toHaveAttribute(
    'data-value',
    row.alias,
  );
  expect(
    fixture.writes.some(
      (w) =>
        w.path.includes('/start') ||
        w.path.includes('/load-model') ||
        w.path.includes('/completions'),
    ),
  ).toBe(false);
});

test('quick deployment uses a bottom sheet on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model' })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Deploy model', exact: true });
  await expect(sheet).toHaveAttribute('data-swipe-direction', 'down');
  await expect(
    sheet.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeEnabled();
  await expect(
    sheet.getByRole('checkbox', { name: 'Available to clients' }),
  ).toHaveCount(0);
  await sheet.getByLabel('Deployment name').fill('Unsaved change');
  await sheet.getByRole('button', { name: 'Close deployment panel' }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Discard changes' })
    .click();
  await expect(sheet).toBeHidden();
});

for (const width of [390, 1440]) {
  test(`shared engine registration panel docks correctly at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 840 });
    await page.goto('/#/engines/discover');
    await page.getByText('Advanced install options', { exact: true }).click();
    await page
      .getByRole('button', { name: 'Register existing engine' })
      .click();
    const panel = page.getByRole('dialog', { name: 'New engine' });
    await expect(panel).toHaveAttribute('data-presentation', 'panel');
    await expect
      .poll(async () => {
        const box = await panel.boundingBox();
        if (!box) return false;
        return width < 768
          ? Math.abs(box.y + box.height - 840) <= 2 && box.width >= 388
          : Math.abs(box.x + box.width - width) <= 2 && box.x > 120;
      })
      .toBe(true);
  });
}
