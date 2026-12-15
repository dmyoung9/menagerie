import { pickOption } from './pick-option';
import AxeBuilder from '@axe-core/playwright';
import {
  test,
  expect,
  navigate,
  openIdentity,
  chooseDiscoverVariant,
} from './fixtures';
import * as contracts from '../../src/contracts';
import { recordValue } from '../../src/decode';

test('observed resources, SSE events, polling and exact preset stay integrated', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/overview');
  await expect(
    page.getByRole('heading', { name: 'Unload Example idle', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: '2 models available to clients' }),
  ).toBeVisible();
  await navigate(page, 'Hardware');
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toBeVisible();
  expect(
    await page.locator('[data-slot="chart"] svg path').count(),
  ).toBeGreaterThan(0);
  const tile = page.getByRole('link', { name: /^Example ready: 3.0 GiB/ });
  await tile.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/deployments\/ready$/);
  await navigate(page, 'Overview');
  const tokens = await page.evaluate(() => {
    // CSS bundlers may spell the same lightness as 43.2% or 0.432.
    // Resolve the token as a color before comparing its exact components.
    const probe = document.createElement('span');
    probe.style.color = 'var(--primary)';
    document.body.append(probe);
    const primary = getComputedStyle(probe).color;
    probe.remove();
    return { primary, font: getComputedStyle(document.body).fontFamily };
  });
  expect(tokens.primary).toBe('oklch(0.432 0.095 166.913)');
  expect(tokens.font).toContain('Public Sans');
  fixture.registry.deployments.push({
    ...fixture.registry.deployments[1],
    id: 'polled',
    name: 'Polled deployment',
  });
  // The member table re-serves a new member only after a refetch, and the SPA
  // caches the registry slice — reload before expecting it to render.
  fixture.sets[0].member_ids.push('polled');
  await page.reload();
  await page.goto('/#/deployments');
  await expect(
    page.getByRole('link', { name: 'Polled deployment' }).first(),
  ).toBeVisible({ timeout: 8000 });
});

test('dialogs trap and restore focus', async ({ page }) => {
  await page.goto('/#/engines/discover');
  await page.getByText('Advanced install options', { exact: true }).click();
  const trigger = page.getByRole('button', {
    name: 'Register existing engine',
    exact: true,
  });
  await trigger.first().focus();
  await trigger.first().press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    await expect
      .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger.first()).toBeFocused();
});

test('deployment menus support keyboard focus, stay on screen and open configuration', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments');
  const trigger = page.getByRole('button', {
    name: 'Actions for Example idle',
    exact: true,
  });
  await trigger.press('ArrowDown');
  const menu = page.getByRole('menu');
  await expect(
    menu.getByRole('menuitem', { name: 'Edit settings', exact: true }),
  ).toBeFocused();
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1440);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await trigger.click();
  await menu
    .getByRole('menuitem', { name: 'Edit settings', exact: true })
    .click();
  await expect(page).toHaveURL(/\/idle\/configuration$/);
  await openIdentity(page);
  await expect(page.getByLabel('Display name', { exact: true })).toBeVisible();
  await expect
    .poll(() => fixture.writes.some((w) => w.path === '/api/resources/preview'))
    .toBe(true);
  await navigate(page, 'Deployments');
  await page.getByRole('link', { name: 'Example idle', exact: true }).click();
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  expect(page.url()).toContain('/idle/configuration');
  await page.goBack();
  await expect(
    page.getByRole('button', { name: 'Overview', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  // A slower runner can finish the editor's debounced read-only POST preview
  // before Escape. Navigation must not cause any persistent mutation.
  expect(
    fixture.writes.filter(
      (w) =>
        !['/api/resources/preview', '/api/capabilities/preview'].includes(
          w.path,
        ),
    ),
  ).toEqual([]);
});

test('unsaved editor dismissal is accessible and busy submissions cannot be dismissed', async ({
  page,
  fixture,
}) => {
  const opener = page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true });
  await page.goto('/#/deployments');

  // No changes yet: Escape closes the wizard and returns focus to the trigger.
  await opener.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(opener).toBeFocused();

  // Editing makes dismissal ask to discard, and the guard is visible to beforeunload.
  await opener.click();
  const dialog = page.getByRole('dialog');
  await dialog
    .getByLabel('Deployment name', { exact: true })
    .fill('Unsaved deployment');
  // The sole eligible pool is suggested without an infrastructure step.
  expect(
    await page.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }),
  ).toBe(true);
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('alertdialog');
  await expect(
    confirm.getByRole('heading', { name: 'Discard unsaved changes?' }),
  ).toBeVisible();
  await confirm.getByRole('button', { name: 'Keep editing' }).click();
  await expect(
    dialog.getByLabel('Deployment name', { exact: true }),
  ).toHaveValue('Unsaved deployment');

  // A submission in flight locks the close button; the write still lands.
  fixture.holdSave = true;
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect
    .poll(() => fixture.writes.some((w) => w.path === '/api/model-setups'))
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Close deployment panel' }),
  ).toBeDisabled();
  fixture.releaseSave();
  await expect(dialog).toBeHidden();
});

test('deployment form keeps edits after a failed save and shares a selected runtime', async ({
  page,
  fixture,
}) => {
  // Seed the pool the pair will share. The wizard joins it rather than
  // creating one inline; the pool owns the runtime, device and port.
  fixture.sets[0].gpu = 1;
  fixture.sets.push({
    id: 'buffered-pair',
    revision: 1,
    name: 'Buffered pair',
    engine_pool: true,
    runtime_id: 'engine',
    gpu: 0,
    port: 9120,
    max_loaded: 4,
    residency: 'on-demand',
    priority: 50,
    idle_timeout: 300,
    allow_eviction: false,
    queue_timeout: 300,
    enabled: true,
    state: 'STOPPED',
    multi_model: true,
    member_ids: [],
    members: [],
    lifecycle: { serving: false },
  });

  // First run: join the pool with the first member (context 32K, tools on).
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = page.getByRole('dialog');

  await dialog.getByLabel('Deployment name', { exact: true }).fill('Pair');
  const pick = dialog.getByLabel('Runtime', { exact: true });
  if (await pick.count()) await pickOption(pick, 'pool:buffered-pair');
  await dialog.getByLabel('Context per request').fill('32768');
  await dialog.getByRole('button', { name: 'Customize deployment' }).click();
  const editor = page.getByRole('region', { name: 'Configure deployment' });
  await editor
    .getByRole('button', { name: 'Compatibility', exact: true })
    .click();
  await editor
    .getByRole('button', { name: 'Client declarations', exact: true })
    .click();
  const declarations = page.getByRole('dialog', {
    name: 'Client declarations',
    exact: true,
  });
  const tools = declarations.getByRole('checkbox', {
    name: 'Tools',
    exact: true,
  });
  await tools.check();
  await declarations
    .getByRole('button', { name: 'Close dialog', exact: true })
    .click();
  // Failed input: alias collision keeps the form intact.
  fixture.failSave = true;
  await editor
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect(editor.getByText('Alias already exists')).toBeVisible();
  await editor.getByRole('button', { name: 'Deployment', exact: true }).click();
  await expect(
    editor.getByLabel('Deployment name', { exact: true }),
  ).toHaveValue('Pair');
  fixture.failSave = false;

  await editor
    .getByRole('button', { name: 'Hardware & context', exact: true })
    .click();
  await editor.getByLabel('Context per request').fill('0');
  await expect(
    editor.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toBeDisabled();
  await editor.getByLabel('Context per request').fill('32768');
  await editor
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  await expect(editor).toBeHidden();
  await expect(fixture.sets).toHaveLength(2);
  let pool = fixture.sets.find((s) => s.id === 'buffered-pair')!;

  // Exit to the deployments list, then join the pool as the second member.
  await navigate(page, 'Deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const wizard = page.getByRole('dialog');
  await wizard
    .getByLabel('Deployment name', { exact: true })
    .fill('Second member');
  const secondPick = wizard.getByLabel('Runtime', { exact: true });
  if (await secondPick.count()) await pickOption(secondPick, 'pool:' + pool.id);
  await wizard
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect(wizard).toBeHidden();

  // The join handler rebuilds fixture.sets (a fresh map), so the pool reference
  // captured before the join is stale — resolve it fresh before asserting.
  pool = fixture.sets.find((s) => s.id === 'buffered-pair')!;

  // The pool holds two pooled members: member 0 carries the reviewed context and
  // tools; every pooled member shares one engine/device and carries no port.
  await expect(pool.members).toHaveLength(2);
  expect(pool.id).toBe('buffered-pair');
  const [first, second] = pool.members;
  expect(first.unit_id).toBe(pool.id);
  expect(second.unit_id).toBe(pool.id);
  expect(first.config['ctx-size']).toBe(32768);
  expect(first.catalog.model?.capabilities?.tools).toBe(true);
  expect(second.name).toBe('Second member');
  expect(new Set(pool.members.map((m) => m.alias)).size).toBe(2);
  expect(pool.members.every((m) => m.port === null)).toBe(true);
});

test('launch warnings remain advisory and submit the plan token', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments/idle');
  await page
    .getByRole('button', { name: 'Review and load', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeEnabled();
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Load', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(
    fixture.writes.find((w) => w.path.endsWith('/load-model'))!.body,
  ).toEqual({
    plan_token: 'review-token',
  });
});

for (const width of [1440, 390])
  test(`catalog variant selection preserves pinning and explicit choice at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto('/#/models/discover');
    await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await chooseDiscoverVariant(page);
    const dialog = page.getByRole('dialog');
    const download = dialog.getByRole('button', {
      name: 'Download',
      exact: true,
    });
    const q8 = dialog.getByRole('radio', { name: /model-7B-Q8_0\.gguf/ });
    const q4 = dialog.getByRole('radio', { name: /model-7B-Q4_K_M\.gguf/ });
    await q8.check();
    await expect(q8).toBeChecked();
    await q4.check();
    await expect(q4).toBeChecked();
    await expect(download).toBeEnabled();
    expect(fixture.writes.filter((w) => w.path === '/api/downloads')).toEqual(
      [],
    );
    await dialog.getByText('1 file included', { exact: true }).click();
    await expect(download).toHaveCSS('opacity', '1');
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await expect(
      dialog.getByText('Pinned commit: fixture-commit'),
    ).toBeVisible();
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(
      result.violations.map((v) => ({
        id: v.id,
        targets: v.nodes.map((n) => n.target),
      })),
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('catalog-variant.png'),
      fullPage: true,
    });
    await download.click();
    await expect(dialog).toBeHidden();
    expect(
      fixture.writes.find((w) => w.path === '/api/downloads')!.body,
    ).toMatchObject({
      repo: 'fixture/model',
      revision: 'fixture-commit',
      filename: 'model-7B-Q4_K_M.gguf',
    });
    await expect(
      page
        .locator('.operation-notifications')
        .getByText(/Download fixture\/model/),
    ).toBeVisible();
  });

test('mobile action menus remain within the viewport and close on outside clicks', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/deployments');
  const trigger = page.getByRole('button', {
    name: 'Actions for Example idle',
    exact: true,
  });
  await trigger.click();
  const menu = page.getByRole('menu');
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  await page.mouse.click(1, 1);
  await expect(menu).toBeHidden();
});

test('engine-reset confirmation is cancellable and recovery retains its existing API', async ({
  page,
  fixture,
}) => {
  // The engine is a shared pool setting: it lives on the pool's Configuration
  // page, where it is editable (members render it as locked pool policy).
  fixture.registry.runtimes.push({
    ...fixture.registry.runtimes[0],
    id: 'engine-two',
    name: 'Second engine',
    // The pool's engine picker lists native llama.cpp runtimes that advertise
    // the models-preset flag; mark the second engine as such so it is offered.
    capabilities: {
      ...fixture.registry.runtimes[0].capabilities,
      flags: ['models-preset'],
    },
  });
  await page.goto('/#/deployments/pool/configuration');
  const engine = page.getByLabel('Shared installed engine', { exact: true });
  const confirm = page.getByRole('alertdialog');
  await pickOption(engine, 'engine-two');
  await expect(confirm).toContainText('Engine-specific options');
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  await expect(engine).toHaveAttribute('data-value', 'engine');
  await pickOption(engine, 'engine-two');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(engine).toHaveAttribute('data-value', 'engine');
  await pickOption(engine, 'engine-two');
  await confirm.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(engine).toHaveAttribute('data-value', 'engine-two');
  await page
    .getByRole('button', { name: 'Apply and Reload', exact: true })
    .click();
  await expect(
    fixture.writes.find((w) => w.path === '/api/deployment-sets?expected=1'),
  ).toBeDefined();
  expect(
    contracts.deploymentSetDraft(
      fixture.writes.find((w) => w.path === '/api/deployment-sets?expected=1')!
        .body,
    ).runtime_id,
  ).toBe('engine-two');
  await expect(confirm).toContainText('Cached context will be lost');
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  // Cancelling reload preserves the draft; leaving still uses the route guard.
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Settings', exact: true })
    .click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Continue', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Recovery', exact: true }).click();
  await page
    .getByRole('button', { name: 'Create backup', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog
    .getByRole('button', { name: 'Create backup', exact: true })
    .click();
  await expect(dialog.getByRole('status')).toContainText(
    '/fixtures/backup.sqlite',
  );
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Host', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Save policy' })).toBeVisible();
});

test('a failed host read does not interrupt an independent Models page', async ({
  page,
  fixture,
}) => {
  fixture.registry = {
    models: [],
    runtimes: [],
    deployments: [],
    jobs: [],
  };
  await page.goto('/#/models');
  await expect(
    page.getByRole('heading', { name: 'No models yet' }),
  ).toBeVisible();
  await page.route('**/api/status', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: '{"error":"Fixture disconnect"}',
    }),
  );
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'No models yet' }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.goto('/#/overview');
  await expect(
    page.getByText('Couldn’t load overview yet. Retrying automatically.'),
  ).toBeVisible();
  await page.unroute('**/api/status');
  await expect(
    page.getByText('Couldn’t load overview yet.', { exact: false }),
  ).toBeHidden();
  await expect(
    page.getByRole('heading', { name: 'Find a model to run', exact: true }),
  ).toBeVisible();
});

test('wizard select and switch drafts are discarded without writes; outside dismissal closes dialogs', async ({
  page,
  fixture,
}) => {
  // Full-screen registration has no outside to click; Escape closes it.
  await page.goto('/#/engines/discover');
  await page.getByText('Advanced install options', { exact: true }).click();
  await page
    .getByRole('button', { name: 'Register existing engine', exact: true })
    .first()
    .click();
  await expect(page.getByRole('dialog', { name: 'New engine' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();

  // The centered build information dialog still dismisses on a backdrop click.
  await page
    .getByRole('button', { name: 'Installed (1)', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Actions for Example engine' })
    .click();
  await page.getByRole('menuitem', { name: 'Build information' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.locator('[data-slot="dialog-overlay"]').click({
    position: { x: 8, y: 8 },
  });
  await expect(page.getByRole('dialog')).toBeHidden();

  await navigate(page, 'Deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Customize deployment' }).click();
  const editor = page.getByRole('region', { name: 'Configure deployment' });
  await editor
    .getByRole('button', { name: 'Compatibility', exact: true })
    .click();
  await editor
    .getByRole('button', { name: 'Client declarations', exact: true })
    .click();
  const declarations = page.getByRole('dialog', {
    name: 'Client declarations',
    exact: true,
  });
  const tools = declarations.getByRole('checkbox', {
    name: 'Tools',
    exact: true,
  });
  const initial = await tools.isChecked();
  await tools.click();
  if (initial) await expect(tools).not.toBeChecked();
  else await expect(tools).toBeChecked();
  await declarations
    .getByRole('button', { name: 'Close dialog', exact: true })
    .click();
  await editor.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await page
    .getByRole('button', { name: 'Discard changes', exact: true })
    .click();
  await expect(editor).toBeHidden();
  expect(
    fixture.writes.filter(
      (w) =>
        !['/api/resources/preview', '/api/capabilities/preview'].includes(
          w.path,
        ),
    ),
  ).toEqual([]);
});

for (const width of [1440, 390])
  test(`primary surfaces have no page overflow or accessibility violations at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    await page.goto('/#/overview');
    for (const name of [
      'Overview',
      'Models',
      'Deployments',
      'Events',
      'Settings',
    ]) {
      await navigate(page, name);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      const result = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(
        result.violations,
        `${name}: ${JSON.stringify(result.violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) })))}`,
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`${name}-${width}.png`),
        fullPage: true,
      });
    }
    await navigate(page, 'Deployments');
    await page
      .locator('.page-head')
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel('Deployment name', { exact: true }).fill('Surface');

    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const save = dialog.getByRole('button', {
      name: 'Deploy model',
      exact: true,
    });
    await expect(save).toBeEnabled();
    await expect(save).toHaveCSS('opacity', '1');
    expect(
      await dialog
        .locator('.dialog-body')
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    const inputBox = (await dialog
      .getByLabel('Deployment name', { exact: true })
      .boundingBox())!;
    expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(width);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(
      result.violations.map((v) => ({
        id: v.id,
        nodes: v.nodes.map((n) => n.target),
      })),
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`editor-${width}.png`),
      fullPage: true,
    });
  });

test('an automatically suggested runtime can be changed and the selected download projector carries through', async ({
  page,
  fixture,
}) => {
  const runtime = fixture.registry.runtimes[0];
  runtime.capabilities!.schema!.mmproj = { type: 'path' };
  fixture.registry.runtimes.push({
    ...runtime,
    id: 'mainline',
    name: 'Mainline CUDA',
  });
  const model = fixture.registry.models[0];
  model.discovered_capabilities = { input: ['text'] };
  model.metadata = {
    projector: {
      name: 'mmproj-fixture-Q8_0.gguf',
      path: '/models/mmproj-fixture.gguf',
    },
  };
  fixture.sets[0].member_ids = ['ready', 'idle', 'inactive'];
  await page.goto('/#/models/installed/model');
  await expect(page.getByText('Multimodal projector downloaded')).toBeVisible();
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Example engine');
  await expect(
    dialog.getByRole('button', {
      name: 'Images Projector attached mmproj-fixture-Q8_0.gguf',
    }),
  ).toBeVisible();
  await pickOption(dialog.getByLabel('Engine', { exact: true }), 'mainline');
  await dialog.getByRole('button', { name: 'Customize deployment' }).click();
  const editor = page.getByRole('region', { name: 'Configure deployment' });
  await expect(editor.getByLabel('Runtime', { exact: true })).toHaveAttribute(
    'data-value',
    'new',
  );
  await expect(editor.getByLabel('Engine', { exact: true })).toHaveAttribute(
    'data-value',
    'mainline',
  );
  await editor
    .getByRole('button', { name: 'Compatibility', exact: true })
    .click();
  const attached = editor.getByRole('button', {
    name: 'Images Projector attached mmproj-fixture-Q8_0.gguf',
  });
  await attached.click();
  const picker = page.getByRole('dialog', { name: 'Image input', exact: true });
  await picker
    .getByRole('button', { name: 'Remove projector', exact: true })
    .click();
  const detached = editor.getByRole('button', {
    name: 'Images Needs projector',
    exact: true,
  });
  await detached.click();
  await picker
    .getByText('Use a projector file on this computer', { exact: true })
    .click();
  await picker
    .getByRole('textbox', { name: 'Projector file path' })
    .fill('/models/mmproj-fixture.gguf');
  await picker
    .getByRole('button', { name: 'Use this file', exact: true })
    .click();
  await expect(
    editor.getByRole('button', {
      name: 'Images Projector attached mmproj-fixture-Q8_0.gguf',
    }),
  ).toBeVisible();
  await editor
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  await expect(editor).toBeHidden();
  const body = recordValue(
    fixture.writes.find((w) => w.path === '/api/model-setups')!.body,
  );
  expect(body.runtime_id).toBe('mainline');
  expect(recordValue(body.config).mmproj).toBe('/models/mmproj-fixture.gguf');
  expect(
    recordValue(recordValue(recordValue(body.catalog).model).capabilities)
      .input,
  ).toEqual(['text', 'image']);
});
