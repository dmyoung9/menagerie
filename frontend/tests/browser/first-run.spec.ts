import { test, expect } from './fixtures';

test('overview keeps client access and detailed hardware one click away', async ({
  page,
}) => {
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: '2 models available to clients' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Deployments', exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('region', { name: 'Right now' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Send test prompt' }),
  ).toHaveCount(0);
  await page.getByRole('link', { name: 'Hardware', exact: true }).click();
  await expect(page).toHaveURL(/#\/hardware$/);
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'GPU processes' }),
  ).toBeVisible();
});

test('installed weights get a direct first deployment action, not another download prompt', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.goto('/');
  await expect(
    page.getByRole('heading', { name: 'Deploy your first model' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Discover models' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Deploy model' }),
  ).toBeVisible();
});

test('a failed model points to its own recovery instead of opening a global warning', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments[1].state = 'FAILED';
  await page.goto('/');
  const attention = page.getByRole('region', {
    name: 'Models that need attention',
  });
  await expect(attention).toContainText('Example idle didn’t load.');
  await attention.getByRole('link', { name: 'View deployment' }).click();
  await expect(page).toHaveURL(/\/deployments\/idle$/);
});

test('empty installation directs model acquisition to Discover', async ({
  page,
  fixture,
}) => {
  // A truly empty installation also has no pools.
  fixture.registry.models = [];
  fixture.registry.runtimes = [];
  fixture.registry.deployments = [];
  fixture.sets = [];
  await page.goto('/');
  await expect(
    page.getByRole('button', { name: 'Discover models', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Add from File', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByText('Get your first response', { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('button', { name: 'Discover models', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/models\/discover$/);
});

test('unloading another deployment still requires consent', async ({
  page,
}) => {
  await page.route('**/api/**/idle/validate', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        errors: [],
        warnings: ['1.0 GiB over budget'],
        estimates: {
          idle: {
            peak_mib: 6800,
            ram_mib: null,
            basis: 'observed',
            sample_count: 2,
            file_size_bytes: 8 * 1024 ** 3,
            kv_mib: null,
            profile_hash: 'fixture-config',
            provenance: 'Observed fixture peaks',
          },
        },
        stops: ['ready'],
        plan_token: 'review-token',
      }),
    }),
  );
  await page.goto('/#/deployments/idle');
  await page
    .getByRole('button', { name: 'Review and load', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeDisabled();
  await dialog.getByRole('checkbox', { name: 'Approve these unloads' }).check();
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeEnabled();
});

test('overview shows live host readings and distinguishes current throughput from the last response', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  fixture.registry.deployments[0].inflight = 1;
  fixture.currentThroughput = {
    deployment_id: 'ready',
    ts: fixture.host.ts,
    prefill_tok_s: 124.1,
    generation_tok_s: 42.6,
  };
  fixture.latestThroughput = {
    deployment_id: 'ready',
    ts: fixture.host.ts - 10,
    prefill_tok_s: 127.3,
    generation_tok_s: 38.2,
  };
  await page.goto('/');
  const live = page.getByRole('region', { name: 'Right now' });
  await expect(live).toContainText('42.6 output tokens/s');
  await expect(live).toContainText('Current response');
  await expect(live).toContainText('1 active request');
  await expect(live.getByRole('meter', { name: 'CPU load' })).toHaveAttribute(
    'value',
    '12',
  );
  await expect(live.getByRole('meter', { name: 'GPU load' })).toHaveAttribute(
    'value',
    '18',
  );
  await expect(live).toContainText('4.0 GiB / 16.0 GiB');
  await expect(live).toContainText('8.6 GiB / 32.0 GiB');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);

  // Shared runtimes can be serving before a per-model live gauge is available.
  delete fixture.currentThroughput;
  fixture.host.ts += 1;
  await expect(live).toContainText('Live rate not reported', {
    timeout: 10000,
  });
  await expect(live).toContainText('Last response: 38.2 output tokens/s');
  await expect(live).not.toContainText('Current response');

  fixture.registry.deployments[0].inflight = 0;
  // Even if a live timing outlives the request, it is not a current reading.
  fixture.currentThroughput = {
    deployment_id: 'ready',
    ts: fixture.host.ts,
    prefill_tok_s: 124.1,
    generation_tok_s: 42.6,
  };
  fixture.host.stale = true;
  fixture.host.ts += 1;
  await expect(live).toContainText('No active requests', { timeout: 10000 });
  await expect(live.getByText('Idle', { exact: true })).toBeVisible();
  await expect(live).toContainText('Last hardware readings');
  await expect(live).toContainText('Last response: 38.2 output tokens/s');
  await expect(live).not.toContainText('42.6 output tokens/s');
  await expect(live).not.toContainText('Current response');
});

test('overview shows separate rates for two active models and keeps the surviving rate', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const [a, b] = fixture.registry.deployments;
  a.inflight = b.inflight = 1;
  const rows = [
    {
      deployment_id: a.id,
      ts: fixture.host.ts,
      generation_tok_s: 42.6,
      prefill_tok_s: null,
    },
    {
      deployment_id: b.id,
      ts: fixture.host.ts,
      prefill_tok_s: 127.3,
      generation_tok_s: null,
    },
  ];
  fixture.currentThroughput = rows[0];
  fixture.modelThroughput = rows;
  await page.goto('/');
  const live = page.getByRole('region', { name: 'Right now' });
  const rates = live.getByRole('list', { name: 'Live rates by model' });
  await expect(
    rates.getByRole('listitem').filter({ hasText: a.name }),
  ).toContainText('42.6 output tokens/s');
  await expect(
    rates.getByRole('listitem').filter({ hasText: b.name }),
  ).toContainText('127.3 prompt tokens/s');
  await expect(live).toContainText('2 active requests');
  fixture.modelThroughput = [rows[0]];
  fixture.host.ts += 1;
  await expect(
    rates.getByRole('listitem').filter({ hasText: b.name }),
  ).toContainText('Live rate not reported');

  a.inflight = 0;
  fixture.currentThroughput = rows[1];
  fixture.modelThroughput = [rows[1]];
  fixture.host.ts += 1;
  await expect(live).toContainText('1 active request');
  await expect(live).toContainText('127.3 prompt tokens/s');
  await expect(live).not.toContainText('42.6 output tokens/s');
});

test('a failed engine install can be retried without abandoning first deployment setup', async ({
  page,
  fixture,
}) => {
  const engine = fixture.registry.runtimes[0];
  fixture.registry.deployments = [];
  fixture.registry.runtimes = [];
  fixture.sets = [];
  const recipeId = 'first-cuda-engine';
  await page.route('**/api/engines/releases', (route) =>
    route.fulfill({
      json: {
        engines: [
          {
            id: 'llama.cpp',
            name: 'llama.cpp',
            description: 'GGUF engine',
            releases: [{ id: recipeId, version: 'example', backend: 'cuda' }],
          },
        ],
      },
    }),
  );
  const submissions: unknown[] = [];
  await page.route('**/api/engines/install', async (route) => {
    submissions.push(route.request().postDataJSON());
    const job = {
      id: 'engine-attempt-' + submissions.length,
      revision: 1,
      name: 'Install llama.cpp example',
      created_at: Date.now() / 1000,
      state: 'QUEUED',
      engine_recipe_id: recipeId,
    };
    fixture.registry.jobs.unshift(job);
    await route.fulfill({ json: job });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  const wizard = page.getByRole('dialog', { name: 'Deploy model' });
  await wizard.getByLabel('Deployment name').fill('My first deployment');
  await wizard.getByRole('button', { name: 'Install engine' }).click();
  await page.getByRole('button', { name: 'View builds for llama.cpp' }).click();
  const catalog = page.getByRole('dialog', { name: 'llama.cpp builds' });
  await catalog.getByRole('button', { name: 'Install', exact: true }).click();
  await expect(
    catalog.getByRole('button', { name: 'Queued — see Events' }),
  ).toBeDisabled();

  Object.assign(fixture.registry.jobs[0], {
    revision: 2,
    state: 'FAILED',
    error: 'The NVIDIA driver does not meet this build’s requirements.',
  });
  await expect(catalog.getByText(/NVIDIA driver does not meet/)).toBeVisible({
    timeout: 15000,
  });
  const retry = catalog.getByRole('button', { name: 'Retry install' });
  await expect(retry).toBeEnabled();
  expect(submissions).toEqual([{ recipe_id: recipeId }]);

  await retry.click();
  await expect(
    catalog.getByRole('button', { name: 'Queued — see Events' }),
  ).toBeDisabled();
  await expect(catalog.getByText(/NVIDIA driver does not meet/)).toHaveCount(0);
  expect(submissions).toEqual([
    { recipe_id: recipeId },
    { recipe_id: recipeId },
  ]);
  fixture.registry.runtimes = [{ ...engine, managed: { recipe_id: recipeId } }];
  Object.assign(fixture.registry.jobs[0], { revision: 2, state: 'SUCCEEDED' });

  await expect(wizard).toBeVisible({ timeout: 15000 });
  await expect(wizard.getByLabel('Deployment name')).toHaveValue(
    'My first deployment',
  );
  await expect(
    wizard.getByRole('button', { name: 'Deploy model' }),
  ).toBeEnabled();
  expect(
    fixture.writes.some((write) => write.path === '/api/model-setups'),
  ).toBe(false);
});
