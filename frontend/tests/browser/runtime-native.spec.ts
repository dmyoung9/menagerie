import { pickOption } from './pick-option';
import { test, expect, navigate } from './fixtures';
import { deploymentDraft, deploymentSetDraft } from '../../src/contracts';

test('new deployments leave tuning and device placement to the engine', async ({
  page,
  fixture,
}) => {
  // A model joins an existing pool; the pool owns the device, and the engine
  // (not the member) decides the runtime tuning.
  await page.goto('/#/deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  // Step 0 pre-fills the only model; the runtime is the joined pool's.
  await dialog.getByLabel('Deployment name', { exact: true }).fill('Automatic');
  await dialog
    .getByRole('button', {
      name: 'Deploy model',
      exact: true,
    })
    .click();
  await expect(dialog).toBeHidden();
  const saved = deploymentDraft(
    fixture.writes.find((w) => w.path === '/api/model-setups')!.body,
  );
  expect(saved.config).toEqual({});
  // The member inherits the pool's device rather than choosing its own.
  expect(saved.gpu).toBe(0);
});

test('a native pool remains a pool even with one model and round-trips its policy', async ({
  page,
  fixture,
}) => {
  // Explicit pool management remains available in the advanced disclosure.
  await page.goto('/#/deployments');
  await page.getByText('Advanced: runtimes', { exact: true }).click();
  await page.getByRole('button', { name: 'New runtime', exact: true }).click();
  const wizard = page.getByRole('dialog');
  await wizard.getByLabel('Name', { exact: true }).fill('Native pool');
  await pickOption(
    wizard.getByLabel('Shared installed engine', { exact: true }),
    'engine',
  );
  // NumberControl commits on blur/Enter, not on fill alone.
  await wizard.getByLabel('Serving port', { exact: true }).fill('8125');
  await wizard.getByLabel('Serving port', { exact: true }).blur();
  await wizard
    .getByRole('button', { name: 'Create runtime', exact: true })
    .click();
  await expect(wizard).toBeHidden();
  // The success toast persists on navigation and can cover Deploy model.
  const notification = page.locator('[data-sonner-toast]').filter({
    hasText: 'Runtime created',
  });
  await notification.getByRole('button', { name: 'Close toast' }).click();
  await expect(notification).toBeHidden();
  // Step 2: pool creation navigates to the pool's detail page, which has no
  // page-level "New deployment" action. Members are added from the deployments
  // list, so return to it before joining the new pool.
  await navigate(page, 'Deployments');
  await page
    .locator('.page-head')
    .getByRole('button', { name: 'Deploy model', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  if (!(await dialog.getByLabel('Runtime', { exact: true }).isVisible())) {
    await dialog.getByRole('button', { name: 'Customize deployment' }).click();
  }
  const runtime = page.getByLabel('Runtime', { exact: true });
  await pickOption(runtime, { label: 'Native pool · Example engine' });
  await page.getByLabel('Deployment name', { exact: true }).fill('Native pool');
  await page
    .getByRole('button', { name: 'Deploy model', exact: true })
    .last()
    .click();
  await expect
    .poll(
      () => fixture.sets.find((g) => g.name === 'Native pool')?.members.length,
    )
    .toBe(1);
  const pool = fixture.sets.find((g) => g.name === 'Native pool')!;
  expect(pool).not.toBeNull();
  expect(pool.multi_model).toBe(true);
  expect(pool.members).toHaveLength(1);
  expect(pool.members[0].port).toBeNull();
  expect(pool.members[0].config).toEqual({});
  expect(pool.enabled).toBe(true);
  expect(pool.runtime_id).toBe('engine');
});

test('native pool device visibility is edited once and saved for all members', async ({
  page,
  fixture,
}) => {
  // Seed a two-model runtime pool, as the detail-page editor edits it: the
  // pool owns engine, device, port and policy; members mirror it with no
  // member ports.
  const member = (id: string) => ({
    id,
    name: `Example ${id}`,
    alias: id,
    artifact_id: 'model',
    runtime_id: 'engine',
    config: {},
    raw_args: [],
    catalog: {},
    enabled: true,
    state: 'STOPPED',
    revision: 1,
    port: null,
    gpu: null,
    residency: 'on-demand',
    priority: 50,
    idle_timeout: 300,
    queue_timeout: 300,
    allow_eviction: false,
    lifecycle: { serving: false },
    profile_snapshot: {
      artifact_id: 'model',
      runtime_id: 'engine',
      config: {},
      raw_args: [],
      catalog: {},
    },
  });
  fixture.registry.deployments.push(member('shared-a'), member('shared-b'));
  fixture.sets.push({
    id: 'shared',
    name: 'Shared pool',
    engine_pool: true,
    runtime_id: 'engine',
    gpu: null,
    port: 8200,
    max_loaded: 4,
    residency: 'on-demand',
    priority: 50,
    idle_timeout: 300,
    allow_eviction: false,
    queue_timeout: 300,
    enabled: true,
    state: 'STOPPED',
    revision: 1,
    multi_model: true,
    member_ids: ['shared-a', 'shared-b'],
    members: [member('shared-a'), member('shared-b')],
    lifecycle: { serving: false },
  });
  await page.goto('/#/deployments/shared');
  await expect(
    page.getByRole('heading', { name: 'Shared pool', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Configuration', exact: true })
    .click();
  await expect(page.getByLabel('GPU', { exact: true })).toBeVisible();
  // One shared device edit; no per-member device controls exist in a pool.
  await expect(page.getByLabel('GPU', { exact: true })).toHaveCount(1);
  await pickOption(page.getByLabel('GPU', { exact: true }), '0');
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect
    .poll(() =>
      fixture.writes.find((entry) =>
        entry.path.startsWith('/api/deployment-sets'),
      ),
    )
    .toBeDefined();
  const saved = deploymentSetDraft(
    fixture.writes.find((entry) =>
      entry.path.startsWith('/api/deployment-sets'),
    )!.body,
  );
  expect(saved.engine_pool).toBe(true);
  expect(saved.members.map((m) => m.gpu)).toEqual([0, 0]);
  expect(saved.members.map((m) => m.port)).toEqual([null, null]);
  expect(new Set(saved.members.map((m) => m.alias)).size).toBe(2);
  expect(new Set(saved.members.map((m) => m.runtime_id)).size).toBe(1);
});

test('pool and model details show one shared process sample and label stale readings', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 320, height: 900 });
  fixture.registry.deployments[0].session_id = 'lead-run';
  fixture.registry.deployments[1].state = 'READY';
  fixture.host.deployments = {
    ready: {
      session_id: 'lead-run',
      rss_mib: 8192,
      gpu_mib: 12288,
      cpu_percent: 550,
    },
    idle: { rss_mib: 1024, gpu_mib: 4096, cpu_percent: 17 },
  };
  await page.goto('/#/deployments/pool');
  const shared = page.getByRole('region', { name: 'Shared router usage' });
  await expect(shared).toBeVisible();
  for (const value of ['8.0 GiB', '12.0 GiB', '550%', 'Live']) {
    await expect(shared.getByText(value, { exact: true })).toBeVisible();
  }
  await expect(shared.getByText('VRAM used', { exact: true })).toBeVisible();
  await expect(shared).toContainText(
    'Usage does not show where weights or cache are placed.',
  );
  await expect(shared.getByText('4.0 GiB', { exact: true })).toHaveCount(0);
  await expect(page.getByText('VRAM (GiB)', { exact: true })).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);

  fixture.host.stale = true;
  await expect(shared).toContainText('Last readings', { timeout: 10000 });
  await page.goto('/#/deployments/idle');
  await expect(shared).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Token throughput' }),
  ).toBeVisible();
});

test('standalone details do not report a prior process as current', async ({
  page,
  fixture,
}) => {
  fixture.sets = [];
  fixture.registry.deployments[0].session_id = 'current-run';
  fixture.host.deployments = {
    ready: {
      session_id: 'older-run',
      rss_mib: 8192,
      gpu_mib: 3072,
      cpu_percent: 0,
    },
  };
  await page.goto('/#/deployments/ready');
  const usage = page.getByRole('region', { name: 'Deployment usage' });
  await expect(usage).toContainText('No readings yet');
  await expect(usage).not.toContainText('8.0 GiB');

  fixture.host.deployments.ready.session_id = 'current-run';
  await page.reload();
  await expect(usage.getByText('0%', { exact: true })).toBeVisible();
  await expect(usage.getByText('8.0 GiB', { exact: true })).toBeVisible();

  fixture.registry.deployments[0].state = 'STOPPED';
  await page.reload();
  await expect(usage).toContainText('Not running');
  await expect(usage).not.toContainText('8.0 GiB');
});

test('device map only shows the current model’s measured allocations', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 920 });
  const member = fixture.registry.deployments[0];
  member.runtime_observation = {
    residency: 'resident',
    source: 'runtime',
    placement: {
      n_ctx: 232192,
      gpu_layers: 48,
      total_layers: 66,
      devices: [
        {
          kind: 'device',
          name: 'CUDA0',
          model: 5 * 1024 ** 3,
          draft_compute: 907 * 1024 ** 2,
        },
        {
          kind: 'host',
          name: 'Host',
          mapped_model: 2 * 1024 ** 3,
          kv: 1020 * 1024 ** 2,
        },
      ],
    },
  };
  await page.goto('/#/deployments/ready');
  const map = page.getByRole('region', { name: 'Memory placement' });
  await expect(map.getByText('48 of 66 layers on GPU')).toBeVisible();
  await expect(
    map.getByRole('heading', { name: 'GPU VRAM · CUDA0' }),
  ).toBeVisible();
  await expect(map.getByRole('heading', { name: 'System RAM' })).toBeVisible();
  await expect(
    map.getByText('Draft compute buffers', { exact: true }).first(),
  ).toBeVisible();
  await expect(map).toContainText('907 MiB');
  await expect(map).toContainText('2.00 GiB');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);

  member.runtime_observation = {
    residency: 'resident',
    source: 'runtime',
    memory: null,
  };
  await page.reload();
  await expect(map.getByText('Placement unavailable')).toBeVisible();
  await expect(map.getByText('48 of 66 layers on GPU')).toHaveCount(0);
  member.runtime_observation = { residency: 'sleeping', source: 'runtime' };
  await page.reload();
  await expect(map.getByText('Model not loaded')).toBeVisible();
});

test('model throughput shows a scoped trend and clears the live speed when idle', async ({
  page,
}) => {
  const now = Date.now() / 1000;
  let running = true;
  let unavailable = false;
  const snapshot = (deployment_id: string, generation_tok_s: number) => ({
    deployment_id,
    generation_tok_s,
    prefill_tok_s: 547.3,
    ts: now,
  });
  await page.route('**/api/deployments/*/throughput/current', (route) => {
    const id = route.request().url().split('/').at(-3)!;
    const isTarget = id === 'ready';
    if (unavailable && isTarget)
      return route.fulfill({ status: 503, json: { error: 'Unreachable' } });
    return route.fulfill({
      status: 200,
      json: {
        inflight: isTarget && running ? 1 : 0,
        current: isTarget && running ? snapshot(id, 6.5) : null,
        last: snapshot(id, isTarget ? 40.7 : 99.9),
        sampled_at: now,
        trend: isTarget
          ? [
              { ts: now - 20, rate: 6.1, segment: 0 },
              { ts: now - 18, rate: 6.3, segment: 0 },
              { ts: now - 2, rate: 6.5, segment: 1 },
            ]
          : [],
      },
    });
  });
  await page.setViewportSize({ width: 360, height: 920 });
  await page.goto('/#/deployments/ready');
  const card = page.getByRole('region', { name: 'Token throughput' });
  await expect(card.getByText('Generating', { exact: true })).toBeVisible();
  await expect(card.getByText('6.5', { exact: true })).toBeVisible();
  await expect(card).toContainText('547.3 prompt tok/s');
  await expect(
    card.getByRole('img', { name: /Measured decode rates/ }),
  ).toBeVisible();
  await expect(card.locator('polyline')).toHaveCount(1);
  await expect(card.locator('circle')).toHaveCount(1);
  await expect(
    page.getByRole('region', { name: 'Shared router usage' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Memory placement' }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);

  unavailable = true;
  await expect(card.getByText('Updating', { exact: true })).toBeVisible();
  await expect(card.getByText('6.5', { exact: true })).toHaveCount(0);
  unavailable = false;
  running = false;
  await expect(card.getByText('Idle', { exact: true })).toBeVisible();
  await expect(card).toContainText('Last measured response');
  await expect(card).toContainText('40.7 output tok/s');
  await expect(card.getByText('6.5', { exact: true })).toHaveCount(0);
  await page.goto('/#/deployments/idle');
  await expect(card).toContainText('99.9 output tok/s');
  await expect(card).not.toContainText('40.7 output tok/s');
});
