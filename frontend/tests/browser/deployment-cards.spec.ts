import { test, expect } from './fixtures';

for (const width of [320, 1440]) {
  test(`deployment cards keep pool, queue and live samples separate at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 980 });
    const [regular, sibling] = fixture.registry.deployments;
    Object.assign(regular, {
      state: 'READY',
      active_alias: 'live-example',
      inflight: 1,
      icon: 'code',
      icon_color: 'purple',
      runtime_observation: {
        residency: 'resident',
        source: 'fixture',
        placement: {
          devices: [{ kind: 'device', model: 6450000000, kv: 2200000000 }],
        },
      },
    });
    Object.assign(sibling, {
      state: 'READY',
      runtime_observation: { residency: 'unloaded', source: 'fixture' },
    });
    const ts = Date.now() / 1000;
    fixture.modelThroughput = [
      {
        deployment_id: regular.id,
        ts,
        prefill_tok_s: null,
        generation_tok_s: 47.5,
        trend: [
          { ts: ts - 2, rate: 44, segment: 0 },
          { ts, rate: 47.5, segment: 0 },
        ],
      },
    ];
    fixture.modelQueue = { [sibling.id]: 1 };

    await page.goto('/#/deployments');
    const card = page.getByRole('article', {
      name: 'Example ready',
      exact: true,
    });
    const other = page.getByRole('article', {
      name: 'Example idle',
      exact: true,
    });
    await expect(card.locator('code + h2')).toHaveText('Example ready');
    await expect(card.locator('code')).toHaveText('live-example');
    await expect(card.locator('[data-deployment-icon=code]')).toHaveAttribute(
      'data-deployment-icon-color',
      'purple',
    );
    await expect(card.getByLabel('Model memory')).toHaveText('Loaded');
    await expect(
      card.getByRole('img', { name: /live output token rate/i }),
    ).toBeVisible();
    await expect(card).toContainText('47.5 tok/s');
    await expect(card).toContainText('model VRAM');
    await expect(other.getByLabel('Model memory')).toHaveText('Unloaded');
    await expect(other).toContainText('Loads on request');
    await expect(other).toContainText('1 request queued');
    await expect(
      other.getByRole('img', { name: /live output token rate/i }),
    ).toHaveCount(0);
    await expect(
      card.getByRole('button', { name: 'Unload shared runtime' }),
    ).toHaveCount(0);
    await card
      .getByRole('button', { name: 'Unload model', exact: true })
      .click();
    await expect
      .poll(
        () =>
          fixture.writes.filter(
            (w) => w.path === '/api/deployments/ready/unload-model',
          ).length,
      )
      .toBe(1);
    expect(fixture.writes.some((w) => w.path.endsWith('/stop'))).toBe(false);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await other.getByRole('link', { name: 'Open Example pool' }).click();
    await expect(page).toHaveURL(/#\/deployments\/pool$/);
    await expect(
      page.getByText('Example pool', { exact: true }).first(),
    ).toBeVisible();
    await expect(
      page.getByText('Models loaded', { exact: true }),
    ).toBeVisible();
    await page.goBack();
    regular.inflight = 0;
    await page.reload();
    await expect(
      card.getByRole('img', { name: /live output token rate/i }),
    ).toHaveCount(0);
  });
}

test('a cold request marks only the requested model as loading', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const [sibling, requested] = fixture.registry.deployments;
  Object.assign(sibling, {
    state: 'STARTING',
    router_start_target: false,
    runtime_observation: null,
  });
  Object.assign(requested, {
    state: 'QUEUED',
    router_start_target: true,
    runtime_observation: null,
  });
  await page.goto('/#/deployments');
  const model = (name: string) =>
    page.getByRole('article', { name, exact: true }).getByLabel('Model memory');
  await expect(model('Example ready')).toHaveText('Unloaded');
  await expect(model('Example idle')).toHaveText('Loading');

  Object.assign(sibling, {
    state: 'READY',
    router_start_target: null,
    runtime_observation: { residency: 'unloaded', source: 'fixture' },
  });
  Object.assign(requested, {
    state: 'READY',
    router_start_target: null,
    runtime_observation: { residency: 'resident', source: 'fixture' },
  });
  fixture.sets[0].state = 'READY';
  await page.reload();
  await expect(model('Example ready')).toHaveText('Unloaded');
  await expect(model('Example idle')).toHaveText('Loaded');

  await page.getByText('Advanced: runtime pools', { exact: true }).click();
  const running = page.getByText('Running', { exact: true });
  await expect(running).toHaveAttribute('data-tone', 'success');
  await expect(running.locator('svg.lucide-check')).toBeVisible();
  await expect(page.getByText('Available', { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('columnheader', { name: 'Status', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('columnheader', { name: 'Model memory', exact: true }),
  ).toHaveCount(0);
});

test('runtime table measures the resident model, not its shared process', async ({
  page,
  fixture,
}) => {
  const [sibling, selected] = fixture.registry.deployments;
  const sample = {
    gpu_mib: 12288,
    rss_mib: 100,
    swap_mib: null,
    cpu_percent: 0,
    pids: [],
  };
  fixture.host.deployments = { [sibling.id]: sample };
  Object.assign(sibling, {
    state: 'READY',
    runtime_observation: { residency: 'unloaded', source: 'fixture' },
  });
  Object.assign(selected, {
    state: 'READY',
    runtime_observation: {
      residency: 'resident',
      source: 'fixture',
      placement: { devices: [{ kind: 'device', model: 4 * 1024 ** 3 }] },
    },
  });
  await page.goto('/#/deployments');
  const rows = () => page.getByRole('row');
  const verify = async () => {
    await page.getByText('Advanced: runtime pools', { exact: true }).click();
    await expect(
      rows().filter({ hasText: 'Example ready' }).getByRole('cell').nth(1),
    ).toHaveText('—');
    await expect(
      rows().filter({ hasText: 'Example idle' }).getByRole('cell').nth(1),
    ).toHaveText('4');
  };
  await verify();
  fixture.host.deployments = {};
  await page.reload();
  await verify();
});
