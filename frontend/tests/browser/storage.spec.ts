import { expect, test } from './fixtures';

test('storage shows measured usage and clears only a reviewed set of old partial downloads', async ({
  page,
}) => {
  const token = 'a'.repeat(64);
  const size = 256 * 1024 ** 2;
  let cleared = false;
  let calls = 0;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: 10 * 1024 ** 3, complete: true },
          {
            id: 'partial_downloads',
            bytes: cleared ? 0 : size,
            complete: true,
          },
        ],
        volume: { total_bytes: 64 * 1024 ** 3, free_bytes: 32 * 1024 ** 3 },
      },
    }),
  );
  await page.route('**/api/storage/partial-downloads', (route) =>
    route.fulfill({ json: { supported: true, count: 1, bytes: size, token } }),
  );
  await page.route('**/api/storage/partial-downloads/clear?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    calls++;
    cleared = true;
    return route.fulfill({ json: { removed: 1, bytes: size, skipped: 0 } });
  });
  await page.goto('/#/settings/storage');
  await expect(page.getByText('10.0 GiB', { exact: true })).toBeVisible();
  await expect(page.getByText('256.0 MiB', { exact: true })).toBeVisible();
  const review = page.getByRole('button', {
    name: 'Review old partial downloads',
  });
  const dialog = page.getByRole('alertdialog');
  await review.click();
  await expect(dialog).toContainText('those bytes will download again');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(calls).toBe(0);
  await review.click();
  await dialog.getByRole('button', { name: 'Clear partial downloads' }).click();
  await expect(
    page.getByText('Cleared 1 partial download (256.0 MiB).'),
  ).toBeVisible();
  await expect(page.getByText('0 MiB', { exact: true })).toBeVisible();
  expect(calls).toBe(1);
});

test('storage hides cleanup when partials are too recent and keeps model actions out of settings', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo: 'example/model',
  });
  await page.route('**/api/storage/partial-downloads', (route) =>
    route.fulfill({
      json: { supported: true, count: 0, bytes: 0, token: 'none' },
    }),
  );
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        named_library: 'models/library',
        categories: [
          { id: 'partial_downloads', bytes: 256 * 1024 ** 2, complete: true },
        ],
        volume: { free_bytes: 300, total_bytes: 600 },
      },
    }),
  );
  const planned = page.waitForResponse('**/api/storage/partial-downloads');
  await page.goto('/#/settings/storage');
  await planned;
  await expect(page.getByText('256.0 MiB', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Refresh storage' }),
  ).toBeEnabled();
  await expect(
    page.getByRole('button', { name: 'Review old partial downloads' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Review file removal' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: 'Manage installed engines' }),
  ).toHaveCount(0);
  await expect(page.getByText('models/library', { exact: true })).toHaveCount(
    0,
  );
});

test('previously removed weights can still be re-downloaded', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo: 'example/model',
    storage_missing: ['weight-0'],
  });
  let restores = 0;
  await page.route('**/api/models/model/storage/restore', (route) => {
    restores++;
    return route.fulfill({ json: { id: 'restore-job', state: 'QUEUED' } });
  });
  await page.goto('/#/models/installed/model');
  await expect(
    page.getByText('Download required', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Deploy model', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Re-download model files' }).click();
  await expect(
    page.getByText('Re-download queued. Follow its progress in Downloads.'),
  ).toBeVisible();
  expect(restores).toBe(1);
});

test('a single installed variant still renders the full variant inspector', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    name: 'Example-Q4_K_M',
    metadata: {},
  });
  await page.goto('/#/models/installed/model');
  await expect(
    page
      .getByRole('group', { name: 'Installed quant', exact: true })
      .getByRole('button', { name: 'Q4_K', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page
      .getByRole('group', { name: 'Installed suffix', exact: true })
      .getByRole('button', { name: 'M', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page
      .getByRole('region', { name: 'Installed model files' })
      .getByRole('row')
      .filter({ hasText: 'Example-Q4_K_M' }),
  ).toBeVisible();
});

test('Files shows the published weight name instead of its backing cache path', async ({
  page,
  fixture,
}) => {
  const path = '/fixture/cache/blobs/ab/abcdef0123456789';
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    local_path: path,
    weight_files: ['Model-Q4_K_M.gguf'],
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(
    page.getByText('Model-Q4_K_M.gguf', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(path, { exact: true })).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Inspect metadata', exact: true })
    .click();
  await expect(page.getByText(path, { exact: true })).not.toBeVisible();
});

test('a referenced model links to the deployment and deletion preserves its files and sibling deployments', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments.forEach((deployment) => {
    deployment.state = 'STOPPED';
  });
  await page.goto('/#/models/installed/model');
  const model = page.getByRole('region', { name: 'Installed model details' });
  await model.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(
    model.getByRole('button', { name: 'Remove model' }),
  ).toBeEnabled();
  await model.getByRole('link', { name: 'Example idle', exact: true }).click();
  await expect(page).toHaveURL(/#\/deployments\/idle$/);
  const remove = page.locator('#main').getByRole('button', {
    name: 'Delete deployment',
    exact: true,
  });
  await remove.click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText(
    'installed model files, engine, and any other deployments stay',
  );
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toBeHidden();
  expect(fixture.writes.filter((w) => w.path.includes('/remove'))).toHaveLength(
    0,
  );
  await remove.click();
  await confirm
    .getByRole('button', { name: 'Delete deployment', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/deployments$/);
  expect(
    fixture.writes
      .filter((w) => w.path.includes('/remove'))
      .map((w) => w.path.split('?')[0]),
  ).toEqual(['/api/deployment-sets/pool/members/idle/remove']);
  expect(fixture.registry.models.map((m) => m.id)).toEqual(['model']);
  expect(fixture.sets[0].member_ids).toEqual(['ready', 'inactive']);
});

test('the runtime model cards describe deployment deletion and stop it while a sibling is loaded', async ({
  page,
}) => {
  await page.goto('/#/deployments/pool');
  await expect(
    page.getByText('Unload this runtime before deleting a deployment.'),
  ).toBeVisible();
  const controls = page.getByRole('button', {
    name: 'Delete deployment',
    exact: true,
  });
  await expect(controls).toHaveCount(3);
  for (const control of await controls.all())
    await expect(control).toBeDisabled();
});

test('model removal confirms the model and all affected deployments in a single action', async ({
  page,
  fixture,
}) => {
  const token = 'c'.repeat(64);
  let writes = 0;
  await page.route('**/api/models/model/library-removal', (route) =>
    route.fulfill({
      json: {
        token,
        files: { bytes: 8 * 1024 ** 3, token: 'f'.repeat(64) },
        blockers: [],
        deployments: [
          { id: 'ready', name: 'Example ready' },
          { id: 'idle', name: 'Example idle' },
          { id: 'inactive', name: 'Example inactive' },
        ],
      },
    }),
  );
  await page.route('**/api/models/model/library-removal?*', (route) => {
    writes++;
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    expect(
      new URL(route.request().url()).searchParams.get('file_token'),
    ).toBeNull();
    fixture.registry.models = [];
    fixture.registry.deployments = [];
    fixture.sets[0].member_ids = [];
    return route.fulfill({
      json: { deleted: 'model', disk_files_preserved: true },
    });
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const remove = page.getByRole('button', {
    name: 'Remove model',
    exact: true,
  });
  const confirmation = page.getByRole('alertdialog');
  await remove.click();
  await expect(
    confirmation.getByRole('list', { name: 'Deployments to delete' }),
  ).toContainText('Example ready');
  await expect(
    confirmation.getByRole('list', { name: 'Deployments to delete' }),
  ).toContainText('Example idle');
  await expect(
    confirmation.getByRole('checkbox', {
      name: /Also remove downloaded files/,
    }),
  ).toBeChecked();
  await expect(
    confirmation.getByRole('button', { name: 'Remove model and files' }),
  ).toBeEnabled();
  await confirmation
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();
  await expect(confirmation).toBeHidden();
  expect(writes).toBe(0);
  await remove.click();
  await confirmation
    .getByRole('checkbox', { name: /Also remove downloaded files/ })
    .uncheck();
  await confirmation
    .getByRole('button', { name: 'Remove model and deployments' })
    .click();
  await expect(page.getByText('No models yet', { exact: true })).toBeVisible();
  expect(writes).toBe(1);
});

test('installed file bulk review distinguishes retained companions from removed files', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  Object.assign(model, {
    source: 'huggingface',
    weight_files: ['Example-Q4_K.gguf'],
    companion_files: [
      {
        id: 'used',
        role: 'projector',
        name: 'mmproj-Q8_0.gguf',
        status: 'downloaded',
      },
      {
        id: 'unused',
        role: 'draft-head',
        name: 'draft-Q4_0.gguf',
        status: 'downloaded',
      },
      {
        id: 'not-local',
        role: 'projector',
        name: 'mmproj-F16.gguf',
        status: 'not_downloaded',
      },
    ],
  });
  await page.route('**/api/models/model/storage/file-removal', (route) => {
    expect(route.request().postDataJSON().sort()).toEqual([
      'unused',
      'used',
      'weights',
    ]);
    return route.fulfill({
      json: {
        token: 'a'.repeat(64),
        allowed: [
          { id: 'weights', name: 'Model weights', bytes: 1024 },
          { id: 'unused', name: 'draft-Q4_0.gguf', bytes: 1024 },
        ],
        blocked: [
          {
            id: 'used',
            name: 'mmproj-Q8_0.gguf',
            reason: 'This file is used by a deployment.',
            deployments: [{ id: 'ready', name: 'Example vision deployment' }],
          },
        ],
      },
    });
  });
  let removes = 0;
  await page.route('**/api/models/model/storage/remove-files?*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      'a'.repeat(64),
    );
    expect(route.request().postDataJSON().sort()).toEqual([
      'unused',
      'used',
      'weights',
    ]);
    removes++;
    model.storage_missing = ['weight-0'];
    model.companion_files = model.companion_files?.filter(
      (row) => row.id === 'used',
    );
    return route.fulfill({ json: { removed: 2, bytes: 2048, skipped: 0 } });
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const table = page.getByRole('table', { name: 'Installed model files' });
  await expect(table.getByText('Draft head', { exact: true })).toBeVisible();
  await expect(table.getByText('mmproj-F16.gguf', { exact: true })).toHaveCount(
    0,
  );
  await table
    .getByRole('checkbox', { name: 'Select all visible files' })
    .check();
  await page.getByRole('searchbox', { name: 'Filename' }).fill('draft');
  await expect(
    page.getByText('3 selected · 2 outside current filters'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Delete selected' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(
    'These files will be kept: mmproj-Q8_0.gguf',
  );
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(removes).toBe(0);
  await expect(
    page.getByRole('link', { name: 'Configure Example vision deployment' }),
  ).toHaveAttribute('href', '#/deployments/ready/configuration');
  await page.getByRole('button', { name: 'Delete selected' }).click();
  await dialog.getByRole('button', { name: 'Delete 2 file entries' }).click();
  await expect.poll(() => removes).toBe(1);
  await expect(
    page.getByRole('button', { name: 'Re-download model files' }),
  ).toBeVisible();
});

test('installed file controls are centered and weights get advisory fit badges', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 690, height: 1185 });
  const model = fixture.registry.models[0];
  Object.assign(model, {
    source: 'huggingface',
    weight_files: ['Example-NVFP4.gguf'],
    companion_files: [
      {
        id: 'aux',
        role: 'draft-head',
        name: 'draft-Q4_0.gguf',
        size_bytes: 1024,
        status: 'downloaded',
      },
    ],
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const table = page.getByRole('table', { name: 'Installed model files' });
  await expect(table.getByText(/NVFP4 · Likely GPU fit/)).toHaveCount(1);
  await expect(
    table.getByRole('row').filter({ hasText: 'draft-Q4_0.gguf' }),
  ).not.toContainText('Likely GPU fit');
  for (const control of [
    table.getByRole('checkbox', { name: 'Select all visible files' }),
    table.getByRole('checkbox', { name: 'Select Example-NVFP4.gguf' }),
    table.getByRole('button', { name: 'Delete Example-NVFP4.gguf' }),
  ]) {
    const offset = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const cell = element.closest('td, th')!.getBoundingClientRect();
      return [
        box.x + box.width / 2 - cell.x - cell.width / 2,
        box.y + box.height / 2 - cell.y - cell.height / 2,
      ];
    });
    expect(Math.abs(offset[0])).toBeLessThan(1);
    expect(Math.abs(offset[1])).toBeLessThan(1);
  }
});

test('installed Files uses the same stacked mobile row with a visible delete action', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    weight_files: ['Example-NVFP4.gguf'],
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const table = page.getByRole('table', { name: 'Installed model files' });
  const name = table.getByText('Example-NVFP4.gguf', { exact: true });
  const row = table
    .getByRole('row')
    .filter({ has: page.getByText('Example-NVFP4.gguf', { exact: true }) });
  const quant = row.getByText(/NVFP4 · Likely GPU fit/);
  const remove = row.getByRole('button', { name: 'Delete Example-NVFP4.gguf' });
  await expect(remove).toBeVisible();
  const nameBox = (await name.boundingBox())!;
  const removeBox = (await remove.boundingBox())!;
  expect(nameBox.height).toBeLessThan(25);
  expect((await quant.boundingBox())!.y).toBeGreaterThanOrEqual(
    nameBox.y + nameBox.height,
  );
  expect(removeBox.x + removeBox.width).toBeLessThan(360);
  expect(removeBox.width).toBeGreaterThanOrEqual(44);
});
