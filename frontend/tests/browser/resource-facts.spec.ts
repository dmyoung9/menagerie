import { pickOption } from './pick-option';
import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixtures';

test('resource preview pairs stacked capacity and allocation selection without policy copy', async ({
  page,
  fixture,
}, testInfo) => {
  // A pool owns the device; joining it is how a wizard member previews on GPU 0.
  // Match the set shape the /api/model-setups handler produces (required
  // "enabled" boolean plus the common group fields the serving decoder expects).
  fixture.sets.push({
    id: 'seed-pool',
    name: 'Seed pool',
    multi_model: true,
    enabled: true,
    runtime_id: 'engine',
    gpu: 0,
    port: 9120,
    residency: 'on-demand',
    priority: 50,
    idle_timeout: 300,
    allow_eviction: false,
    queue_timeout: 300,
    revision: 1,
    state: 'STOPPED',
    member_ids: [],
    members: [],
    lifecycle: { serving: true },
  });
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  const selector = dialog.getByLabel('Runtime', { exact: true });
  if (await selector.count()) await pickOption(selector, 'pool:seed-pool');
  await dialog.getByRole('button', { name: 'Customize deployment' }).click();
  await page.getByRole('button', { name: 'Hardware & context' }).click();
  const preview = page.getByRole('complementary', {
    name: 'Deployment resource preview',
  });
  await expect(preview.getByRole('heading', { name: /GPU 0/ })).toBeVisible();
  await expect(preview.locator('.recharts-bar')).toHaveCount(4);
  await expect(preview.getByText('Budget', { exact: true })).toBeVisible();
  await expect(preview.getByText('Capacity', { exact: true })).toBeVisible();
  await preview.getByRole('application').first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    preview.locator('.recharts-tooltip-wrapper').first(),
  ).toBeVisible();
  const weights = preview
    .locator('.resource-legend button')
    .filter({ hasText: 'Weights' });
  await weights.focus();
  await page.keyboard.press('Enter');
  await expect(weights).toHaveAttribute('aria-pressed', 'true');
  await expect(preview.getByRole('status')).toContainText('Weights');
  await expect(preview).not.toContainText('Advisory accounting only');
  await expect(preview).not.toContainText('No memory is reserved');
  await expect(preview).not.toContainText('Launch stops only');
  await page.screenshot({
    path: testInfo.outputPath('projected-capacity-pair.png'),
    fullPage: true,
  });
});

test('over-budget launch facts have no acknowledgment gate', async ({
  page,
}) => {
  await page.goto('/#/deployments/idle');
  await page
    .getByRole('button', { name: 'Review and load', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText('1.0 GiB over budget', { exact: true }),
  ).toBeVisible();
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Load', exact: true }),
  ).toBeEnabled();
  await expect(
    dialog.getByRole('cell', { name: 'observed · 2 runs' }),
  ).toBeVisible();
});

test('process ownership, RAM residency and per-GPU telemetry stay explicit', async ({
  page,
  fixture,
}, testInfo) => {
  fixture.host.processes = [
    { pid: 101, name: 'fixture-engine', gpu_mib: 3072 },
    { pid: 202, name: 'external-worker', gpu_mib: null },
  ];
  fixture.host.deployments = {
    ready: {
      gpu_mib: 3072,
      gpu_by_device_mib: { '0': 3072, '1': 0 },
      rss_mib: 512,
      pids: [101],
    },
  };
  fixture.host.gpus.push({
    index: 1,
    name: 'Second fixture GPU',
    total_mib: 8192,
    used_mib: 1024,
    free_mib: 7168,
    utilization: 0,
  });
  await page.goto('/#/hardware');
  await expect(
    page.getByRole('heading', { name: 'GPU processes', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: 'external-worker', exact: true }),
  ).toBeVisible();
  await pickOption(page.getByLabel('Process ownership'), 'menagerie');
  await expect(
    page.getByRole('cell', { name: 'external-worker', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('cell', { name: 'fixture-engine', exact: true }),
  ).toBeVisible();
  await page.getByLabel('Filter GPU processes').fill('not-a-process');
  await expect(page.getByText('No matching processes.')).toBeVisible();
  await expect(
    page.getByRole('columnheader', { name: 'PID', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('Telemetry GPU')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'GPU memory', exact: true }),
  ).toBeVisible();
  await pickOption(page.getByLabel('Telemetry time window'), '5');
  await expect(
    page.getByRole('heading', { name: 'Decode throughput', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'GPU 0 · Fixture GPU', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', {
      name: 'GPU 1 · Second fixture GPU',
      exact: true,
    }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('resource-overview-desktop.png'),
    fullPage: true,
  });
});

test('deployment and pool details show only the selected model’s measured throughput', async ({
  page,
  fixture,
}) => {
  const rates: Record<string, [number | null, number]> = {
    ready: [181.5, 42.6],
    idle: [null, 12.3],
  };
  await page.route('**/api/deployments/*/throughput?*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    return route.fulfill({
      json: rates[id]
        ? [
            {
              ts: fixture.host.ts,
              prefill_tok_s: rates[id][0],
              generation_tok_s: rates[id][1],
            },
          ]
        : [],
    });
  });
  await page.goto('/#/deployments/ready');
  const prefill = page.getByRole('list', { name: 'Prefill throughput legend' });
  const generation = page.getByRole('list', {
    name: 'Generation throughput legend',
  });
  await expect(prefill).toContainText('181.5 prompt tokens/s');
  await expect(generation).toContainText('42.6 output tokens/s');
  await expect(page.locator('.recharts-line-dot')).toHaveCount(2);
  await expect(
    page.getByText('12.3 output tokens/s', { exact: true }),
  ).toHaveCount(0);

  await page.goto('/#/deployments/pool');
  const idle = page.locator('[data-slot="card"]').filter({
    has: page.getByRole('heading', { name: 'Performance · Example idle' }),
  });
  await expect(
    idle.getByText('12.3 output tokens/s', { exact: true }),
  ).toBeVisible();
  await expect(
    idle.getByRole('list', { name: 'Prefill throughput legend' }),
  ).toContainText('—');
  await expect(
    idle.getByText('42.6 output tokens/s', { exact: true }),
  ).toHaveCount(0);
});

test('history shows per-configuration measured counts, peaks and individual failed runs', async ({
  page,
  fixture,
}) => {
  const now = fixture.host.ts;
  await page.route('**/api/history/resources*', (route) =>
    route.fulfill({
      json: [
        {
          artifact_id: 'model',
          model_name: 'Fixture model',
          profile_hash: 'abcdef0123456789',
          run_count: 2,
          first_run_at: now - 3600,
          last_run_at: now,
          configuration: { 'ctx-size': 8192, parallel: 1 },
          runtime_name: 'Fixture engine',
          gpu_index: 0,
          gpu: { sample_count: 2, mean_peak_mib: 2048, max_peak_mib: 3072 },
          ram: { sample_count: 1, mean_peak_mib: 512, max_peak_mib: 512 },
          runs: [
            {
              id: 'earlier-run',
              started_at: now - 3600,
              ended_at: now - 3500,
              outcome: 'stopped',
              peak_gpu_mib: 1024,
              peak_ram_mib: 512,
            },
            {
              id: 'run',
              started_at: now,
              ended_at: now + 1,
              outcome: 'failed',
              peak_gpu_mib: 3072,
              peak_ram_mib: null,
            },
          ],
        },
      ],
    }),
  );
  await page.goto('/#/deployments/ready');
  await expect(
    page.getByRole('heading', { name: 'Observed resource history' }),
  ).toBeVisible();
  await expect(
    page.getByText(
      /Fixture model · Fixture engine · 8,192 tokens · 1 slot · 2 runs/,
    ),
  ).toBeVisible();
  await expect(page.getByText('Individual runs', { exact: true })).toHaveCount(
    0,
  );
  await page.getByRole('link', { name: 'View individual runs' }).last().click();
  await expect(
    page.getByRole('cell', { name: 'failed', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: '—', exact: true }).first(),
  ).toBeVisible();
});

test('resource views remain usable at 320px with reduced motion', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/#/hardware');
  await expect(
    page.getByRole('heading', { name: 'Live resource trends' }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(results.violations).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath('resource-overview-mobile.png'),
    fullPage: true,
  });
});

test('hardware attribution keeps a shared runtime with its matching GPU total', async ({
  page,
  fixture,
}) => {
  const [owner] = fixture.registry.deployments;
  Object.assign(owner, {
    engine_pool: true,
    unit_id: 'pool',
    unit_name: 'Example shared runtime',
  });
  const [gpu] = fixture.host.gpus;
  fixture.host.process_gpu_totals = [
    { ...gpu, used_mib: 5120, free_mib: (gpu.total_mib ?? 16384) - 5120 },
  ];
  fixture.host.gpus[0] = { ...gpu, used_mib: 1024 };
  fixture.host.deployments = {
    [owner.id]: {
      gpu_by_device_mib: { [String(gpu.index)]: 4096 },
      gpu_mib: 4096,
    },
  };
  await page.goto('/#/hardware');
  const resourceMap = page.locator('.live-resources');
  await expect(
    resourceMap.getByText('Example shared runtime', { exact: true }),
  ).toBeVisible();
  await expect(
    resourceMap.getByText('5 GiB used', { exact: false }),
  ).toBeVisible();
});
