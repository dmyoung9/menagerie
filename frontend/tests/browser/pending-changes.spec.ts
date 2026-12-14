import { test, expect, openCard } from './fixtures';
import { deploymentSetDraft } from '../../src/contracts';
import { editable } from '../../src/editor-state';

test('loaded shared settings reopen the retained proposal and remain editable after failure', async ({
  page,
  fixture,
}) => {
  fixture.sets[0].state = 'READY';
  fixture.sets[0].proposed_configuration = deploymentSetDraft({
    ...fixture.sets[0],
    name: 'Proposed pool',
    members: fixture.registry.deployments.map((row) =>
      editable('deployments', row),
    ),
  });
  await page.route('**/api/deployments/pool/pending', (route) =>
    route.fulfill({
      json: {
        pending: true,
        affected: ['Example pool'],
        loaded: true,
        inflight: 0,
        op: { state: 'failed', error: 'Previous runtime restored' },
      },
    }),
  );
  await page.goto('/#/deployments/pool/configuration');
  const name = page.getByLabel('Name', { exact: true });
  await expect(name).toHaveValue('Proposed pool');
  await expect(name).toBeEnabled();
  await expect(page.getByText('Previous runtime restored')).toBeVisible();
  await name.fill('Corrected pool');
  await expect(
    page.getByRole('button', { name: 'Apply and Reload', exact: true }),
  ).toHaveCount(1);
  expect(
    fixture.writes.filter((write) =>
      write.path.startsWith('/api/deployment-sets'),
    ),
  ).toEqual([]);
});

for (const activity of ['unloaded', 'idle', 'busy'] as const) {
  test(`editor application actions follow the whole pool when ${activity}`, async ({
    page,
    fixture,
  }) => {
    if (activity === 'unloaded')
      fixture.registry.deployments.forEach((row) => {
        row.state = 'STOPPED';
      });
    fixture.sets[0].inflight = activity === 'busy' ? 2 : 0;
    await page.goto('/#/deployments/idle/configuration');
    const label =
      activity === 'unloaded'
        ? 'Apply'
        : activity === 'idle'
          ? 'Apply and Reload'
          : 'Apply and Reload when Idle';
    await expect(
      page.getByRole('button', { name: label, exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Apply and Reload Now', exact: true }),
    ).toHaveCount(activity === 'busy' ? 1 : 0);
    expect(
      fixture.writes.filter((write) =>
        write.path.startsWith('/api/model-setups'),
      ),
    ).toEqual([]);
  });
}

test('pending changes require fresh review, show unload scope, and can be cancelled', async ({
  page,
}) => {
  let state = 'pending';
  const applications: unknown[] = [];
  await page.route('**/api/deployments/ready/pending', (route) =>
    route.fulfill({
      json: {
        pending: true,
        loaded: true,
        inflight: 2,
        affected: ['Alpha', 'Beta'],
        op: { state, error: null },
      },
    }),
  );
  await page.route('**/api/deployments/ready/review-apply', (route) =>
    route.fulfill({
      json: {
        plan_token: 'fresh-reviewed-token',
        scope_fingerprint: 'exact-scope',
        affected: ['Alpha', 'Beta'],
        stop_names: ['Other runtime'],
        errors: [],
      },
    }),
  );
  await page.route('**/api/deployments/ready/request-apply', (route) => {
    applications.push(route.request().postDataJSON());
    state = 'queued';
    return route.fulfill({ json: {} });
  });
  await page.route('**/api/deployments/ready/cancel', (route) => {
    expect(route.request().method()).toBe('POST');
    state = 'cancelled';
    return route.fulfill({ json: {} });
  });
  await page.goto('/#/deployments/ready/configuration');
  await page
    .getByRole('button', { name: 'Apply and Reload when Idle', exact: true })
    .click();
  const confirmation = page.getByRole('alertdialog');
  await expect(confirmation).toContainText('Alpha, Beta');
  await expect(confirmation).toContainText('Also unload: Other runtime');
  await expect(confirmation).toContainText('Cached context will be lost');
  expect(applications).toEqual([]);
  await confirmation
    .getByRole('button', { name: 'Apply and Reload when Idle', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Cancel scheduled reload' }),
  ).toBeVisible();
  expect(applications).toEqual([
    {
      token: 'fresh-reviewed-token',
      scope_fingerprint: 'exact-scope',
      mode: 'idle',
      confirm_interrupt: false,
    },
  ]);
  await page.getByRole('button', { name: 'Cancel scheduled reload' }).click();
  await expect(
    page.getByRole('button', {
      name: 'Apply and Reload when Idle',
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByText('Configuration not applied', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Apply and Reload Now', exact: true })
    .click();
  await expect(confirmation).toContainText('Interrupt active requests now');
  expect(applications).toHaveLength(1);
  await confirmation
    .getByRole('button', { name: 'Apply and Reload Now', exact: true })
    .click();
  await expect.poll(() => applications.length).toBe(2);
  expect(applications[1]).toMatchObject({
    mode: 'now',
    confirm_interrupt: true,
  });
});

test('unclassified downloaded companions are selectable without losing the editor draft', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  fixture.registry.models[0].repo = 'example/weights';
  fixture.registry.models[0].weight_files = ['same-Q4_0.gguf'];
  fixture.registry.models[0].metadata = {
    projector: {
      name: 'same projector',
      path: '/synthetic/same-mmproj-' + 'x'.repeat(120) + '.gguf',
    },
  };
  fixture.registry.models[0].source_revision = 'a'.repeat(40);
  fixture.registry.runtimes[0].capabilities!.schema!.mmproj = {
    type: 'string',
  };
  await page.route('**/api/registry/downloaded_files', (route) =>
    route.fulfill({
      json: [
        ...[
          {
            id: 'other-projector',
            name: 'other-mmproj.gguf',
            role: 'projector',
            repo: 'elsewhere/weights',
          },
          {
            id: 'matching-projector',
            name: 'same-mmproj-' + 'x'.repeat(120) + '.gguf',
            role: 'projector',
            repo: 'example/weights',
          },
          {
            id: 'possible-projector',
            name: 'other-family-mmproj.gguf',
            repo: 'example/weights',
          },
          {
            id: 'actual-weights',
            name: 'model-weights.gguf',
            repo: 'example/weights',
            registered_artifact_id: 'model',
          },
          {
            id: 'actual-draft',
            name: 'mtp-draft.gguf',
            role: 'draft-head',
            repo: 'example/weights',
          },
        ].map((file) => ({
          source_revision: 'a'.repeat(40),
          status: 'downloaded',
          local_path: '/synthetic/' + file.name,
          ...file,
        })),
        {
          id: 'other-file',
          name: 'unclassified.bin',
          repo: 'example/weights',
          source_revision: 'a'.repeat(40),
          status: 'downloaded',
          local_path: '/synthetic/unclassified.bin',
        },
      ],
    }),
  );
  await page.goto('/#/deployments/idle/configuration');
  await openCard(page, 'model');
  await page
    .getByRole('region', { name: 'Model capabilities' })
    .getByRole('button', { name: /^Images/ })
    .click();
  const picker = page.getByRole('dialog', {
    name: 'Image input',
  });
  await expect(
    picker.getByRole('button', { name: /same-mmproj/ }),
  ).toBeVisible();
  await expect(
    picker.getByRole('button', { name: /other-mmproj|other-family-mmproj/ }),
  ).toHaveCount(0);
  await expect(
    picker.getByRole('button', {
      name: /model-weights|mtp-draft|unclassified.bin/,
    }),
  ).toHaveCount(0);
  await expect(picker.getByRole('listitem').first()).toContainText(
    'same-mmproj',
  );
  expect(
    await picker.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await picker.getByRole('button', { name: 'Show unverified files' }).click();
  await expect(
    picker.getByRole('button', { name: /model-weights|mtp-draft/ }),
  ).toHaveCount(0);
  await picker.getByRole('button', { name: /unclassified.bin/ }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByRole('button', {
      name: 'Images Projector attached unclassified.bin',
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
  await expect
    .poll(
      () =>
        fixture.registry.deployments.find((row) => row.id === 'idle')
          ?.profile_snapshot?.config.mmproj,
    )
    .toBe('/synthetic/unclassified.bin');
});

test('configuration failure keeps the mobile status and recovery actions separate', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route('**/api/deployments/ready/pending', (route) =>
    route.fulfill({
      json: {
        pending: true,
        affected: ['Alpha'],
        loaded: true,
        inflight: 0,
        op: { state: 'failed', error: 'Port 8121 is already occupied' },
      },
    }),
  );
  await page.route('**/api/deployments/ready/review-apply', (route) =>
    route.fulfill({
      json: {
        plan_token: 'reviewed',
        scope_fingerprint: 'reviewed-scope',
        affected: ['Alpha'],
        stop_names: [],
        errors: [],
        loaded: true,
        inflight: 0,
      },
    }),
  );
  await page.goto('/#/deployments/ready/configuration');
  const status = page.getByRole('group', { name: 'Configuration application' });
  const retry = status.getByRole('button', {
    name: 'Apply and Reload',
    exact: true,
  });
  const technical = status.getByText('Port 8121 is already occupied', {
    exact: true,
  });
  await expect(status.getByRole('alert')).toContainText('They’re still saved');
  await expect(technical).toBeHidden();
  await expect(
    page.getByRole('button', { name: 'Discard', exact: true }),
  ).toHaveCount(0);
  await expect(
    status.getByRole('button', {
      name: 'Discard proposed configuration',
      exact: true,
    }),
  ).toBeVisible();
  const description = (await status.getByRole('alert').boundingBox())!;
  expect((await retry.boundingBox())!.y).toBeGreaterThan(
    description.y + description.height,
  );
  await status.getByText('Technical details', { exact: true }).click();
  await expect(technical).toBeVisible();
  await retry.click();
  await expect(page.getByRole('alertdialog')).toContainText(
    'Restart the pool containing Alpha',
  );
});
