import { openPicker, pickOption } from './pick-option';
import { expect, test } from './fixtures';

test('expert activity shows the compact heatmap and exact counts for the selected layer', async ({
  page,
  fixture,
}) => {
  const member = fixture.registry.deployments[0];
  member.runtime_observation = {
    residency: 'resident',
    source: 'runtime',
    expert_activity: {
      captured_at: Date.now() / 1000,
      sampled_steps: 4,
      experts_per_layer: 256,
      top_k: 2,
      layers: [
        {
          layer: 0,
          counts: [
            [3, 4],
            [6, 4],
          ],
        },
        {
          layer: 20,
          counts: [
            [222, 4],
            [7, 3],
            [106, 1],
          ],
        },
      ],
    },
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/deployments/ready');
  const card = page.getByRole('region', { name: 'Expert activity' });
  await expect(
    card.getByRole('img', { name: /Expert selection frequency/ }),
  ).toBeVisible();
  await expect(card).toContainText('Last recorded sample');
  await expect(card).not.toContainText('Live samples');
  await pickOption(card.getByLabel('Layer', { exact: true }), '20');
  await expect(
    card.getByRole('heading', { name: 'Most selected in layer 20' }),
  ).toBeVisible();
  await expect(card.getByText('Expert 222', { exact: true })).toBeVisible();
  await expect(card).not.toContainText('Expert 3');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);

  await page.goto('/#/deployments/idle');
  await expect(card).toHaveCount(0); // No expert data from a sibling may appear.
});

test('supported deployments sample by default and can save an explicit opt-out', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/deployments/idle/configuration');
  const toggle = page.getByRole('checkbox', { name: 'Sample expert activity' });
  await expect(toggle).toHaveCount(0);
  fixture.registry.models[0].architecture = 'qwen35moe';
  fixture.registry.models[0].metadata = {
    'qwen35moe.block_count': 41,
    'qwen35moe.expert_count': 256,
    'qwen35moe.expert_used_count': 8,
  };
  fixture.registry.runtimes[0].capabilities!.schema![
    'menagerie-expert-activity'
  ] = { type: 'boolean', label: 'Sample expert activity' };
  await page.reload();
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect(toggle).not.toBeChecked();
  await page
    .getByRole('button', { name: 'Apply and Reload', exact: true })
    .click();
  await expect
    .poll(() =>
      fixture.writes.some(
        ({ body }) =>
          JSON.stringify(body).includes('"menagerie-expert-activity":false') &&
          JSON.stringify(body).includes('"ctx-size":8192'),
      ),
    )
    .toBe(true);
});

test('a hybrid model omits its leading dense layers without renumbering routing', async ({
  page,
  fixture,
}) => {
  const deployment = fixture.registry.deployments[0];
  deployment.runtime_observation = {
    residency: 'resident',
    source: 'runtime',
    expert_activity: {
      captured_at: Date.now() / 1000,
      sampled_steps: 1,
      experts_per_layer: 32,
      top_k: 4,
      layers: Array.from({ length: 22 }, (_, at) => ({
        layer: at + 2,
        counts: [
          [2, 1],
          [7, 1],
          [11, 1],
          [31, 1],
        ],
      })),
    },
  };
  await page.goto('/#/deployments/ready');
  const card = page.getByRole('region', { name: 'Expert activity' });
  await expect(card).toContainText('22 routed layers observed');
  await expect(card).toContainText('2 leading dense layers omitted');
  const picker = card.getByLabel('Layer', { exact: true });
  await expect(picker).toHaveAttribute('data-value', '2');
  await expect(
    (await openPicker(picker)).and(
      page.getByRole('option', { name: 'Layer 0', exact: true }),
    ),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await pickOption(picker, '23');
  await expect(card.getByText('Most selected in layer 23')).toBeVisible();
});

test('default-on sampling shows its empty card before the first report', async ({
  page,
  fixture,
}) => {
  fixture.registry.deployments[0].expert_activity_enabled = true;
  await page.goto('/#/deployments/ready');
  const activity = page.getByRole('region', { name: 'Expert activity' });
  await expect(
    activity.getByText('No samples yet', { exact: true }),
  ).toBeVisible();
});
