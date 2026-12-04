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
  await card.getByLabel('Layer', { exact: true }).selectOption('20');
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
