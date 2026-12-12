import { test, expect } from './fixtures';

test('listed, resident, and disabled are independent; load and connection use the correct scope', async ({
  page,
  fixture,
}) => {
  const [ready, idle, inactive] = fixture.registry.deployments;
  Object.assign(ready, {
    runtime_observation: { residency: 'unloaded', source: 'fixture' },
    active_alias: 'served-ready',
    alias: 'desired-ready',
    changes_pending: true,
    member_availability: true,
  });
  Object.assign(inactive, {
    state: 'READY',
    runtime_observation: { residency: 'resident', source: 'fixture' },
    member_availability: true,
  });
  idle.member_availability = true;
  await page.goto('/#/deployments');
  const readyRow = page.getByRole('article', {
    name: 'Example ready',
    exact: true,
  });
  await expect(readyRow.getByLabel('Client access')).toContainText('Available');
  await expect(readyRow.getByLabel('Model memory')).toHaveText('Unloaded');
  await expect(
    readyRow.getByRole('button', { name: 'Load model' }),
  ).toHaveCount(0);
  await readyRow.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Connections' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Model ID', exact: true }),
  ).toHaveAttribute('data-value', 'served-ready');
  await page.getByText('Example request', { exact: true }).click();
  await expect(page.getByText(/"model":"served-ready"/)).toBeVisible();
  await page.goBack();

  await page.getByRole('button', { name: 'Disabled (1)' }).click();
  const inactiveRow = page.getByRole('article', {
    name: 'Example inactive',
    exact: true,
  });
  await expect(inactiveRow.getByLabel('Client access')).toHaveText('Disabled');
  await expect(inactiveRow.getByLabel('Model memory')).toHaveText('Loaded');
  await inactiveRow
    .getByRole('button', { name: 'Enable', exact: true })
    .click();
  await expect(page.getByRole('dialog')).toContainText(
    'Nothing loads immediately',
  );
  await page.keyboard.press('Escape');

  fixture.sets[0].enabled = false;
  await page.goto('/#/deployments');
  await page.reload();
  const idleRow = page.getByRole('article', {
    name: 'Example idle',
    exact: true,
  });
  await expect(idleRow.getByLabel('Client access')).toHaveText(
    'Runtime disabled',
  );
  await expect(idleRow.getByRole('button', { name: 'Load model' })).toHaveCount(
    0,
  );
  await expect(
    idleRow.getByRole('button', { name: 'Connect', exact: true }),
  ).toHaveCount(0);
});

test('unload from a model names the shared scope before any write', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  await page.goto('/#/deployments/ready');
  await page
    .getByRole('button', { name: 'Unload shared runtime', exact: true })
    .click();
  const review = page.getByRole('dialog', { name: 'Unload Example pool?' });
  await expect(review).toBeVisible();
  await expect(review.getByRole('listitem')).toHaveText([
    'Example ready',
    'Example idle',
    'Example inactive',
  ]);
  await expect(review.getByText(/Client settings do not change/)).toBeVisible();
  await review.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(fixture.writes.some((write) => write.path.endsWith('/stop'))).toBe(
    false,
  );
});

test('model unload uses the member endpoint and leaves the shared action separate', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  fixture.sets[0].engine_pool = true;
  const ready = fixture.registry.deployments[0];
  ready.engine_pool = true;
  ready.runtime_observation = { residency: 'resident', source: 'fixture' };
  await page.goto('/#/deployments/ready');
  await expect(
    page.getByRole('button', { name: 'Unload shared runtime', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Unload model', exact: true }).click();
  await expect
    .poll(
      () =>
        fixture.writes.filter(({ path }) => path.includes('unload-model'))
          .length,
    )
    .toBe(1);
  expect(fixture.writes.at(-1)?.path).toBe(
    '/api/deployments/ready/unload-model',
  );
  expect(fixture.writes.some(({ path }) => path.endsWith('/stop'))).toBe(false);
});
