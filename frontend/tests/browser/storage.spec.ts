import { expect, test } from './fixtures';

test('the full-drive map opens details and reviews removal in Storage', async ({
  page,
}) => {
  const token = 'a'.repeat(64);
  const size = 256 * 1024 ** 2;
  let removed = false;
  let calls = 0;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: removed ? 0 : size, complete: true },
          { id: 'engines', bytes: 1024 ** 3, complete: true },
          { id: 'cache', bytes: 1024 ** 2, complete: true },
          { id: 'partial_downloads', bytes: 1024 ** 2, complete: true },
        ],
        items: [
          {
            id: 'model',
            category: 'models',
            kind: removed ? 'missing' : 'weights',
            label: 'Example model',
            model_id: 'model',
            used_by: ['Example service'],
            bytes: removed ? 0 : size,
            file_count: removed ? 0 : 1,
            files: removed ? [] : ['example.gguf'],
          },
          {
            id: 'pending',
            category: 'models',
            kind: 'partial',
            label: 'example/incomplete',
            bytes: 1024 ** 2,
            file_count: 1,
            files: [],
          },
          {
            id: 'engine',
            category: 'engines',
            kind: 'engine',
            label: 'Example llama.cpp build',
            bytes: 1024 ** 3,
            file_count: 1,
            files: [],
          },
        ],
        volume: { total_bytes: 64 * 1024 ** 3, free_bytes: 32 * 1024 ** 3 },
      },
    }),
  );
  await page.route('**/api/models/model/deletion', (route) =>
    route.fulfill({
      json: {
        token,
        bytes: size,
        files: ['example.gguf'],
        kept: [],
        blockers: [],
        deployments: [{ id: 'service', name: 'Example service' }],
        will_stop: [
          { id: 'unit', name: 'Example service', member_id: 'service' },
        ],
      },
    }),
  );
  await page.route('**/api/models/model/deletion?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    calls++;
    removed = true;
    return route.fulfill({ json: { removed_bytes: size } });
  });
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto('/#/settings/storage');
  await expect(
    page.getByText('Other or reserved', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('example/incomplete')).toBeVisible();
  await expect(page.getByText('Used by: Example service')).toBeVisible();
  await page.getByRole('button', { name: /Engines 1.0 GiB/ }).click();
  await expect(page.getByText('Example llama.cpp build')).toBeVisible();
  const action = page.getByRole('button', { name: 'Delete Example model' });
  const dialog = page.getByRole('alertdialog');
  await action.click();
  await expect(dialog).toContainText('Stops: Example service');
  await expect(
    dialog.getByRole('list', { name: 'Files to delete' }),
  ).toContainText('example.gguf');
  await expect(
    dialog.getByRole('list', { name: 'Deployments to delete' }),
  ).toContainText('Example service');
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(calls).toBe(0);
  await action.click();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(
    page.getByText('Freed 256.0 MiB.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Example model', { exact: true })).toHaveCount(0);
  await expect(page.getByText('example/incomplete')).toBeVisible();
  await page
    .getByRole('searchbox', { name: 'Find a file or build' })
    .fill('Example model');
  await expect(page.getByText('No files match this search.')).toBeVisible();
  expect(calls).toBe(1);
});

test('an empty partial list does not show a cleanup action or a partial category', async ({
  page,
}) => {
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: 0, complete: true },
          { id: 'partial_downloads', bytes: 0, complete: true },
        ],
        items: [],
        volume: { free_bytes: 300, total_bytes: 600 },
      },
    }),
  );
  await page.goto('/#/settings/storage');
  await expect(
    page.getByText('Nothing stored here.').filter({ visible: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Review old partial downloads' }),
  ).toHaveCount(0);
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

test('a saved deployment with missing files offers an explicit restore instead of Load', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    storage_missing: ['weight-0'],
  });
  let restores = 0;
  await page.route('**/api/models/model/storage/restore', (route) => {
    restores++;
    return route.fulfill({ json: { id: 'restore-job', state: 'QUEUED' } });
  });
  await page.goto('/#/deployments/idle');
  await expect(page.getByText('Files missing', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Review and load' }),
  ).toHaveCount(0);
  expect(restores).toBe(0);
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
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
    model.getByRole('button', { name: 'Delete model' }),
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
  await page.route('**/api/models/model/deletion', (route) =>
    route.fulfill({
      json: {
        token,
        bytes: 8 * 1024 ** 3,
        files: ['example.gguf'],
        kept: [],
        blockers: [],
        will_stop: [],
        deployments: [
          { id: 'ready', name: 'Example ready' },
          { id: 'idle', name: 'Example idle' },
          { id: 'inactive', name: 'Example inactive' },
        ],
      },
    }),
  );
  await page.route('**/api/models/model/deletion?*', (route) => {
    writes++;
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    fixture.registry.models = [];
    fixture.registry.deployments = [];
    fixture.sets[0].member_ids = [];
    return route.fulfill({ json: { removed_bytes: 8 * 1024 ** 3 } });
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const remove = page.getByRole('button', {
    name: 'Delete model',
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
    confirmation.getByRole('list', { name: 'Files to delete' }),
  ).toContainText('example.gguf');
  await expect(confirmation.getByRole('checkbox')).toHaveCount(0);
  await confirmation
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();
  await expect(confirmation).toBeHidden();
  expect(writes).toBe(0);
  await remove.click();
  await confirmation
    .getByRole('button', { name: 'Delete', exact: true })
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
    expect(route.request().postDataJSON().sort()).toEqual(['unused', 'used']);
    return route.fulfill({
      json: {
        token: 'a'.repeat(64),
        allowed: [{ id: 'unused', name: 'draft-Q4_0.gguf', bytes: 1024 }],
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
    expect(route.request().postDataJSON().sort()).toEqual(['unused', 'used']);
    removes++;
    model.companion_files = model.companion_files?.filter(
      (row) => row.id === 'used',
    );
    return route.fulfill({ json: { removed: 1, bytes: 1024, skipped: 0 } });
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
    page.getByText('2 selected · 1 outside current filters'),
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
  await dialog.getByRole('button', { name: 'Delete 1 file entry' }).click();
  await expect.poll(() => removes).toBe(1);
  await expect(
    page.getByText('Example-Q4_K.gguf', { exact: true }),
  ).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Filename' }).fill('');
  await expect(
    page.getByText('Example-Q4_K.gguf', { exact: true }),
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
  await expect(
    table.getByRole('checkbox', { name: 'Select Example-NVFP4.gguf' }),
  ).toHaveCount(0);
  for (const control of [
    table.getByRole('checkbox', { name: 'Select all visible files' }),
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

test('Storage lets users review a companion with no model entry', async ({
  page,
}) => {
  const label = 'mmproj-example.gguf';
  const token = 'd'.repeat(64);
  const size = 200 * 1024 ** 2;
  let removed = false;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: removed ? 0 : size, complete: true },
        ],
        items: removed
          ? []
          : [
              {
                id: 'projector',
                category: 'models',
                kind: 'companion',
                label,
                file_id: 'by-file',
                model_id: null,
                bytes: size,
                file_count: 1,
                files: [],
              },
            ],
        volume: { total_bytes: 1024 ** 3, free_bytes: 400 * 1024 ** 2 },
      },
    }),
  );
  await page.route('**/api/storage/companions/by-file/removal', (route) => {
    expect(route.request().method()).toBe('GET');
    return route.fulfill({
      json: {
        token,
        blocked: [],
        allowed: [{ id: 'by-file', name: label, bytes: size }],
      },
    });
  });
  await page.route('**/api/storage/companions/by-file/remove?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    removed = true;
    return route.fulfill({ json: { bytes: size, removed: 1, skipped: 0 } });
  });
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto('/#/settings/storage');
  const action = page.getByRole('button', { name: 'Delete… ' + label });
  await action.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(label);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(removed).toBe(false);
  await action.click();
  await dialog
    .getByRole('button', { name: 'Remove companion', exact: true })
    .click();
  await expect(
    page.getByText('Removed 200.0 MiB.', { exact: true }),
  ).toBeVisible();
  await expect(action).toHaveCount(0);
});

test('installed Files use the last fit reading without making one up', async ({
  page,
  fixture,
}) => {
  const saved = fixture.host;
  fixture.registry.models[0].size_bytes = 6 * 1024 ** 3;
  fixture.host = { ...saved, stale: true, gpus: [] };
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  const files = page.getByRole('region', { name: 'Files on this machine' });
  const legend = files.getByLabel('Model fit estimates');
  await expect(files.getByTitle(/^Fit estimate unavailable/)).toBeVisible();
  await expect(legend.locator('time')).toHaveCount(0);

  fixture.host = { ...saved, ts: Date.now() / 1000 };
  await expect(
    files.getByRole('table').getByTitle(/^Likely GPU fit/),
  ).toBeVisible();
  fixture.host = { ...saved, stale: true, gpus: [] };
  await page.waitForResponse(
    async (response) =>
      response.url().endsWith('/api/status') &&
      (await response.json()).host?.stale,
  );
  await expect(
    files.getByRole('table').getByTitle(/^Likely GPU fit/),
  ).toBeVisible();
});

test('Storage can remove weights retained after a model leaves the library', async ({
  page,
}) => {
  const size = 256 * 1024 ** 2;
  const token = 'a'.repeat(64);
  let removed = false;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: removed ? 0 : size, complete: true },
        ],
        items: removed
          ? []
          : [
              {
                id: 'retained',
                category: 'models',
                kind: 'retained-weights',
                label: 'Removed model',
                model_id: 'model',
                bytes: size,
                file_count: 1,
                files: ['retained.gguf'],
              },
            ],
        volume: { total_bytes: 2 * size, free_bytes: size },
      },
    }),
  );
  await page.route('**/api/storage/models/model/removal', (route) =>
    route.fulfill({
      json: { token, bytes: size, deployments: [], will_stop: [] },
    }),
  );
  await page.route('**/api/storage/models/model/remove?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    removed = true;
    return route.fulfill({ json: { bytes: size, skipped: 0 } });
  });
  await page.goto('/#/settings/storage');
  await page.getByRole('button', { name: 'Delete… Removed model' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Delete files?');
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(
    page.getByText('Files deleted. Freed 256.0 MiB.', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Removed model', { exact: true })).toHaveCount(0);
});

test('Storage previews bulk cleanup and names what will stay', async ({
  page,
}) => {
  const token = 'a'.repeat(64);
  let writes = 0;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [{ id: 'models', bytes: 0, complete: true }],
        items: [],
        volume: { total_bytes: 1024, free_bytes: 512 },
      },
    }),
  );
  await page.route('**/api/storage/model-cleanup', (route) =>
    route.fulfill({
      json: {
        token,
        targets: [
          {
            id: 'missing',
            type: 'missing',
            label: 'Old model',
            bytes: 0,
            deployments: ['Old deployment'],
          },
        ],
        blocked: [{ label: 'Current model', reason: 'Serving requests' }],
      },
    }),
  );
  await page.route('**/api/storage/model-cleanup?*', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(new URL(route.request().url()).searchParams.get('token')).toBe(
      token,
    );
    expect(route.request().postDataJSON()).toEqual(['missing']);
    writes++;
    return route.fulfill({ json: { removed: 1, bytes: 0, errors: [] } });
  });
  await page.goto('/#/settings/storage');
  const review = page.getByRole('button', { name: 'Select models and files…' });
  if (!(await review.isVisible())) {
    await page.getByRole('button', { name: /^Models 0 MiB$/ }).click();
  }
  await review.click();
  const dialog = page.getByRole('alertdialog');
  await expect(
    dialog.getByRole('list', { name: 'Available to delete' }),
  ).toContainText('Old deployment');
  await expect(dialog).toContainText('Current model: Serving requests');
  expect(writes).toBe(0);
  await expect(
    dialog.getByRole('button', { name: 'Delete selected (0)' }),
  ).toBeDisabled();
  await dialog.getByRole('checkbox', { name: /Old model/ }).check();
  await dialog.getByRole('button', { name: 'Delete selected (1)' }).click();
  await expect(page.getByText('Removed 1 entry. Freed 0 MiB.')).toBeVisible();
});

test('Storage shows actual unregistered filenames and deletes one without deleting its sibling', async ({
  page,
}) => {
  const token = 'a'.repeat(64);
  let removed = false;
  const size = 256 * 1024 ** 2;
  await page.route('**/api/storage', (route) =>
    route.fulfill({
      json: {
        categories: [
          { id: 'models', bytes: size * (removed ? 1 : 2), complete: true },
        ],
        items: ['part-1.gguf', 'part-2.gguf']
          .filter((name) => !removed || name !== 'part-1.gguf')
          .map((name) => ({
            id: name,
            file_id: name,
            category: 'models',
            kind: 'cached-file',
            label: name,
            description: 'publisher/model',
            bytes: size,
            file_count: 1,
            files: [],
          })),
        volume: { total_bytes: size * 4, free_bytes: size },
      },
    }),
  );
  await page.route(
    '**/api/storage/cached-files/part-1.gguf/deletion',
    (route) =>
      route.fulfill({ json: { token, bytes: size, files: ['part-1.gguf'] } }),
  );
  await page.route(
    '**/api/storage/cached-files/part-1.gguf/deletion?*',
    (route) => {
      expect(route.request().method()).toBe('POST');
      expect(new URL(route.request().url()).searchParams.get('token')).toBe(
        token,
      );
      removed = true;
      return route.fulfill({ json: { bytes: size, skipped: 0 } });
    },
  );
  await page.goto('/#/settings/storage');
  await page.getByRole('button', { name: 'Delete… part-1.gguf' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('part-1.gguf');
  await expect(dialog).not.toContainText('part-2.gguf');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('File deleted. Freed 256.0 MiB.')).toBeVisible();
  await expect(page.getByText('part-1.gguf', { exact: true })).toHaveCount(0);
  await expect(page.getByText('part-2.gguf', { exact: true })).toBeVisible();
});
