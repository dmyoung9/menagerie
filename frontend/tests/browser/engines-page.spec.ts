import { expect, test } from './fixtures';

test('Engines has its own navigation page; Settings keeps the host controls', async ({
  page,
}) => {
  await page.goto('/#/settings');
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save policy' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Engines', exact: true }),
  ).toHaveCount(0);

  const engineLink = navigation.getByRole('link', { name: 'Engines' });
  await expect(navigation.getByRole('list', { name: 'Run' })).toContainText(
    'Engines',
  );
  await engineLink.click();
  await expect(page).toHaveURL(/#\/engines$/);
  await expect(engineLink).toHaveAttribute('aria-current', 'page');
  await expect(
    page.getByRole('heading', { name: 'Engines', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Example engine', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Discover', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Discover engines', exact: true }),
  ).toBeVisible();
  await page.getByText('Advanced install options', { exact: true }).click();
  await page.getByRole('button', { name: 'Register existing engine' }).click();
  await expect(page.getByRole('dialog', { name: 'New engine' })).toBeVisible();
});

test('legacy engine deep links work and mobile nav closes after selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto('/#/settings/engines');
  await expect(page).toHaveURL(/#\/engines$/);
  await expect(
    page.getByRole('heading', { name: 'Installed engines', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle Sidebar' }).click();
  const navigation = page.getByRole('navigation', { name: 'Main navigation' });
  await expect(navigation).toBeVisible();
  await navigation.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(navigation).toBeHidden();
  await expect(
    page.getByRole('heading', { name: 'Settings', exact: true }),
  ).toBeVisible();
});

test('the pool wizard engine detour preserves the draft', async ({ page }) => {
  await page.goto('/#/deployments');
  await page.getByText('Advanced: runtime pools', { exact: true }).click();
  await page.getByRole('button', { name: 'New pool', exact: true }).click();
  const wizard = page.getByRole('dialog');
  await wizard
    .getByRole('textbox', { name: 'Name', exact: true })
    .fill('Draft pool');
  await wizard
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/engines\/discover$/);
  await page.getByRole('button', { name: 'Return to pool setup' }).click();
  await expect(page).toHaveURL(/#\/deployments$/);
  await expect(
    wizard.getByRole('textbox', { name: 'Name', exact: true }),
  ).toHaveValue('Draft pool');
  await expect(
    wizard.getByRole('button', { name: 'Create pool', exact: true }),
  ).toBeVisible();
});

test('the deployment wizard can visit Engines and resume setup', async ({
  page,
  fixture,
}) => {
  fixture.registry.runtimes = [];
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const wizard = page.getByRole('dialog');
  await wizard
    .getByRole('button', { name: 'Install engine', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/engines\/discover$/);
  await page
    .getByRole('button', { name: 'Return to deployment', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/deployments$/);
  await expect(
    wizard.getByRole('heading', { name: 'Deploy model', exact: true }),
  ).toBeVisible();
});

for (const width of [320, 1440]) {
  test(`installed build details show only its runtimes and a live pulse at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 920 });
    const [engine] = fixture.registry.runtimes;
    const [owner] = fixture.sets;
    const [first, second] = fixture.registry.deployments;
    fixture.registry.runtimes.push({
      ...engine,
      id: 'different-build',
      name: 'Prism test build',
    });
    fixture.sets.push({
      ...owner,
      id: 'different-owner',
      name: 'Prism test runtime',
      runtime_id: 'different-build',
      port: 8130,
      member_ids: [],
    });
    Object.assign(owner, { state: 'READY', inflight: 1 });
    first.config.parallel = 2;
    second.config.parallel = 2;
    first.runtime_observation = { residency: 'resident', source: 'fixture' };
    second.state = 'READY';
    second.runtime_observation = { residency: 'unloaded', source: 'fixture' };
    await page.goto('/#/engines');
    const installed = page.getByRole('article', {
      name: 'Example engine installed',
    });
    await expect(
      installed.locator('[data-metric="deployments"] .lucide-server'),
    ).toBeVisible();
    await expect(
      installed.locator('[data-metric="runtimes"] .lucide-network'),
    ).toBeVisible();
    const deploymentColor = await installed
      .locator('[data-metric="deployments"] svg')
      .evaluate((icon) => getComputedStyle(icon).color);
    await page
      .getByRole('link', { name: 'Details for Example engine' })
      .click();
    await expect(page).toHaveURL(/#\/engines\/details\?build=engine$/);
    const header = page.locator('header[aria-labelledby="engine-build-name"]');
    await expect(
      header.getByRole('heading', { name: engine.name }),
    ).toBeVisible();
    const bounds = await header.boundingBox();
    expect(bounds?.height).toBeLessThan(200);
    await expect(
      page.getByRole('heading', { name: 'Runtimes' }),
    ).toBeInViewport();

    const card = page.getByRole('article', {
      name: 'Example pool runtime',
      exact: true,
    });
    const deploymentIcon = card.locator(
      '[data-metric="deployments"] .lucide-server',
    );
    await expect(deploymentIcon).toHaveCSS('color', deploymentColor);
    await expect(
      card.getByRole('img', { name: '1 loaded model' }).locator('.lucide-box'),
    ).toBeVisible();
    await expect(
      card
        .getByRole('img', { name: '2 configured parallel requests per model' })
        .locator('.lucide-message-square'),
    ).toBeVisible();
    await expect(
      card.getByRole('img', { name: 'Recent active requests on this runtime' }),
    ).toBeVisible();
    await expect(
      page.getByRole('article', { name: 'Prism test runtime runtime' }),
    ).toHaveCount(0);
    await expect(card.getByRole('link', { name: 'Settings' })).toHaveAttribute(
      'href',
      '#/deployments/pool/configuration',
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    owner.inflight = 0;
    await page.reload();
    await expect(
      card.getByRole('img', { name: 'Recent active requests on this runtime' }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: 'New runtime variant' }).click();
    const dialog = page.getByRole('dialog', { name: 'New runtime variant' });
    await expect(
      dialog.getByText('Example engine', { exact: true }),
    ).toBeVisible();
    await dialog.getByLabel('Name', { exact: true }).fill('Parallel test');
    await dialog
      .getByRole('button', { name: 'Create runtime', exact: true })
      .click();
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/#\/engines\/details\?build=engine$/);
    expect(
      fixture.writes.find((w) => w.path === '/api/deployment-sets')?.body,
    ).toMatchObject({
      name: 'Parallel test',
      runtime_id: 'engine',
      members: [],
    });
    expect(fixture.writes.some((w) => /\/(start|stop)$/.test(w.path))).toBe(
      false,
    );
  });
}

test('Discover opens managed builds and queues only the selected build', async ({
  page,
  fixture,
}) => {
  const recipe = {
    id: 'later',
    version: 'test-2',
    backend: 'cpu',
    requirements: 'CPU only',
  };
  const [existing] = fixture.registry.runtimes;
  existing.managed = { recipe_id: 'current', backend: 'cuda' };
  await page.route('**/api/engines/releases', (r) =>
    r.fulfill({
      json: {
        engines: [
          {
            id: 'llama',
            name: 'llama.cpp',
            description: 'Standard test engine',
            releases: [
              { id: 'current', version: 'test-1', backend: 'cuda' },
              recipe,
            ],
          },
          {
            id: 'prism',
            name: 'Prism',
            description: 'Example fork',
            releases: [],
          },
        ],
      },
    }),
  );
  const chosen: unknown[] = [];
  await page.route('**/api/engines/install', (r) => {
    chosen.push(r.request().postDataJSON());
    return r.fulfill({
      json: {
        id: 'engine-job',
        revision: 1,
        name: 'Install build',
        created_at: 1,
        state: 'QUEUED',
        engine_recipe_id: recipe.id,
      },
    });
  });
  await page.goto('/#/engines/discover');
  await page
    .getByRole('searchbox', { name: 'Search available engines' })
    .fill('cpu');
  await expect(
    page.getByRole('article', { name: 'Prism download' }),
  ).toHaveCount(0);
  const open = page.getByRole('button', { name: 'View builds for llama.cpp' });
  await open.click();
  const sheet = page.getByRole('dialog', { name: 'llama.cpp builds' });
  await expect(
    sheet.getByRole('button', { name: 'Installed', exact: true }),
  ).toBeDisabled();
  await sheet.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(
    sheet.getByRole('button', { name: 'Queued — see Events', exact: true }),
  ).toBeDisabled();
  expect(chosen).toEqual([{ recipe_id: recipe.id }]);
  await sheet
    .getByRole('button', { name: 'Close builds', exact: true })
    .click();
  await expect(sheet).toBeHidden();
  await expect(open).toBeFocused();
  await page
    .getByRole('button', { name: 'Installed (1)', exact: true })
    .click();
  await page.getByRole('link', { name: 'Details for Example engine' }).click();
  await page.getByRole('link', { name: 'View builds', exact: true }).click();
  await expect(sheet).toBeVisible();
  expect(chosen).toHaveLength(1);
});

test('refreshes stable builds and offers newer installs without switching engines', async ({
  page,
  fixture,
}) => {
  const [installed] = fixture.registry.runtimes;
  installed.version = 'b123';
  installed.managed = { recipe_id: 'old', backend: 'cpu', source: 'llama.cpp' };
  let stable = 1;
  await page.route('**/api/engines/releases', (route) =>
    route.fulfill({
      json: {
        engines: [
          {
            id: 'llama.cpp',
            name: 'llama.cpp',
            releases: [
              {
                id: stable === 1 ? 'old' : 'latest-stable-cpu',
                version: stable === 1 ? 'b123' : 'b124',
                stable_version: stable === 1 ? 'v1.1.0' : 'v1.2.0',
                backend: 'cpu',
                source: 'llama.cpp',
              },
            ],
          },
        ],
      },
    }),
  );
  const installs: unknown[] = [];
  await page.route('**/api/engines/install', (route) => {
    installs.push(route.request().postDataJSON());
    return route.fulfill({
      json: {
        id: 'engine-update-job',
        revision: 1,
        created_at: 1,
        state: 'QUEUED',
        name: 'Install stable',
        engine_recipe_id: 'latest-stable-cpu',
      },
    });
  });

  await page.goto('/#/engines/discover');
  const open = page.getByRole('button', { name: 'View builds for llama.cpp' });
  await open.click();
  const sheet = page.getByRole('dialog', { name: 'llama.cpp builds' });
  await expect(sheet.getByText('v1.1.0 · CPU')).toBeVisible();
  await expect(
    sheet.getByRole('button', { name: 'Installed', exact: true }),
  ).toBeDisabled();
  await sheet.getByRole('button', { name: 'Close builds' }).click();

  stable = 2;
  await page.getByRole('button', { name: 'Check for updates' }).click();
  await open.click();
  await expect(sheet.getByText('v1.2.0 · CPU')).toBeVisible();
  await expect(sheet.getByText('Build b124')).toBeVisible();
  await expect(sheet.getByText('v1.1.0 · CPU')).toHaveCount(0);
  expect(installs).toEqual([]);
  await sheet.getByRole('button', { name: 'Install update' }).click();
  expect(installs).toEqual([
    { recipe_id: 'latest-stable-cpu', replace_engine_id: installed.id },
  ]);
  expect(installed.managed.recipe_id).toBe('old');
  await sheet.getByRole('button', { name: 'Close builds' }).click();

  await page.goto('/#/engines/discover?recipe=old');
  await expect(sheet.getByText('v1.2.0 · CPU')).toBeVisible();
});
