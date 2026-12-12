import { openPicker, pickOption } from './pick-option';
import { test, expect } from './fixtures';

test('overview shows one resident model, holds manual choice and never invents missing RAM', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const [alpha, beta, unavailable] = fixture.registry.deployments;
  const mib = 1024 ** 2;
  alpha.name = 'Alpha';
  alpha.inflight = 0;
  alpha.runtime_observation = {
    source: 'fixture',
    residency: 'resident',
    placement: {
      gpu_layers: 20,
      total_layers: 24,
      devices: [
        { kind: 'device', model: 1024 * mib, kv: 128 * mib },
        { kind: 'host', mapped_model: 256 * mib, compute: 32 * mib },
      ],
    },
  };
  beta.state = 'READY';
  beta.name = 'Beta';
  beta.inflight = 1;
  beta.runtime_observation = {
    source: 'fixture',
    residency: 'resident',
    memory: {
      status: 'measured',
      effective: {
        devices: [{ kind: 'device', model: 4096 * mib, context: 512 * mib }],
      },
    },
  };
  unavailable.state = 'READY';
  unavailable.runtime_observation = {
    source: 'fixture',
    residency: 'sleeping',
  };
  await page.goto('/#/overview');
  const box = page.getByRole('region', { name: 'Model placement' });
  const select = box.getByRole('button', { name: 'Loaded model placement' });
  await expect(box).toContainText('2 loaded');
  const choices = await openPicker(select);
  await expect(choices.filter({ hasText: 'Auto · Beta' })).toHaveCount(1);
  await expect(choices.filter({ hasText: unavailable.name })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(box).toContainText('4.5 GiB');
  await expect(box).toContainText('Not reported'); // Missing device is not 0.
  await expect(box).not.toContainText('Partial CPU offload');
  await pickOption(select, alpha.id);
  await expect(box).toContainText('288 MiB');
  await expect(box).toContainText(
    '20 / 24 layers on GPU · Partial CPU offload',
  );
  beta.inflight = 2;
  fixture.host.ts += 1;
  await expect(select).toHaveAttribute('data-value', alpha.id);

  alpha.runtime_observation = { source: 'fixture', residency: 'sleeping' };
  fixture.host.ts += 1;
  await expect(select).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(box).toContainText('4.5 GiB');
  await expect(box).not.toContainText('288 MiB');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test('overview never calls a ready router or a memory estimate loaded', async ({
  page,
  fixture,
}) => {
  for (const member of fixture.registry.deployments) {
    member.state = 'READY';
    member.runtime_observation = {
      source: 'fixture',
      residency: 'unloaded',
      memory: {
        status: 'measured',
        effective: { devices: [{ kind: 'device', model: 2 ** 30 }] },
      },
    };
  }
  await page.goto('/#/overview');
  const box = page.getByRole('region', { name: 'Model placement' });
  await expect(box).toContainText(
    'Load a model to see where its memory is allocated.',
  );
  await expect(box).not.toContainText('1.0 GiB');
});
