import { pickOption } from './pick-option';
import { expect, test } from './fixtures';

test('compares the selected resident deployments with one prompt, no invented speed', async ({
  page,
  fixture,
}) => {
  let request: unknown;
  for (const row of fixture.registry.deployments.slice(0, 2)) {
    row.state = 'READY';
    row.runtime_observation = { source: 'fixture', residency: 'resident' };
  }
  await page.route('**/api/benchmarks/compare', (route) => {
    request = route.request().postDataJSON();
    return route.fulfill({
      json: {
        targets: [
          {
            deployment_id: 'ready',
            reply: 'First response',
            status: 'complete',
            first_text_ms: 100,
            native_decode_tokens_per_s: 52,
            output_tokens: 6,
            quality: null,
          },
          {
            deployment_id: 'idle',
            reply: 'Second response',
            status: 'complete',
            first_text_ms: 200,
            native_decode_tokens_per_s: null,
            output_tokens: 6,
            quality: null,
          },
        ],
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/deployments');
  await page.getByRole('link', { name: 'Compare models' }).click();
  await page
    .getByLabel('Prompt', { exact: true })
    .fill('Explain rain in a sentence.');
  await page.getByRole('button', { name: 'Run comparison' }).click();
  await expect(page.getByText('First response')).toBeVisible();
  await expect(page.getByText('Second response')).toBeVisible();
  await expect(page.getByText('52 tok/s')).toBeVisible();
  await expect(page.getByText('Unavailable')).toBeVisible();
  expect(request).toEqual({
    deployment_ids: ['ready', 'idle'],
    prompt: 'Explain rain in a sentence.',
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('compare never starts an unloaded model', async ({ page }) => {
  await page.goto('/#/deployments/compare');
  await expect(
    page.getByText('Compare won’t load or swap models for you.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Run comparison' }),
  ).toBeDisabled();
});

test('shows task accuracy separately and does not request a test conversation', async ({
  page,
  fixture,
}) => {
  for (const row of fixture.registry.deployments.slice(0, 2)) {
    row.state = 'READY';
    row.runtime_observation = { source: 'fixture', residency: 'resident' };
  }
  await page.route('**/api/benchmarks/compare', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      deployment_ids: ['ready', 'idle'],
      suite: 'quality',
    });
    await route.fulfill({
      json: {
        targets: ['ready', 'idle'].map((id, index) => ({
          deployment_id: id,
          reply: null,
          status: 'partial',
          first_text_ms: 220,
          native_decode_tokens_per_s: null,
          output_tokens: 12,
          quality: { correct: index + 1, scored: 2, attempted: 3 },
        })),
      },
    });
  });
  await page.goto('/#/deployments/compare');
  await pickOption(page.getByLabel('Workload', { exact: true }), 'quality');
  await expect(page.getByLabel('Prompt', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Run comparison' }).click();
  await expect(page.getByText('1 / 2 scored (3 attempts)')).toBeVisible();
  await expect(page.getByText('2 / 2 scored (3 attempts)')).toBeVisible();
  await expect(
    page.getByText('Only part of the workload completed.'),
  ).toHaveCount(2);
});
