import type { Locator } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './fixtures';

const longRepo = 'fixture/' + 'LongModelName'.repeat(6) + '-27B-GGUF';
const unknownRepo = 'fixture/unknown';
const revision = '9217f5db79a29953eb74d5343926648285ec7e67';
const capabilities = {
  input: ['text', 'image'],
  output: ['audio'],
  tools: true,
  decision_model: true,
};

async function expectUnclipped(card: Locator) {
  await expect(card).toBeVisible();
  expect(
    await card.evaluate((element) => {
      const tile = element.getBoundingClientRect();
      return (
        Array.from(element.querySelectorAll('h2, button, [data-metric]')).every(
          (child) => {
            const bounds = child.getBoundingClientRect();
            return bounds.left >= tile.left && bounds.right <= tile.right + 1;
          },
        ) && element.clientWidth >= element.scrollWidth
      );
    }),
  ).toBe(true);
}

for (const width of [1440, 320]) {
  test(`Installed and Discover cards keep stats and actions readable at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const model = fixture.registry.models[0];
    const acquired = {
      ...model,
      source: 'huggingface',
      repo: longRepo,
      source_revision: revision,
      metadata: { pipeline_tag: 'image-text-to-text' },
      discovered_capabilities: capabilities,
    };
    fixture.registry.models = [
      { ...acquired, name: 'Example-Q4_K_M.gguf' },
      {
        ...acquired,
        id: 'q4-other',
        name: 'AlternateWeights.gguf',
        quantization: '15',
        quantization_label: 'Q4_K_M',
      },
      { ...acquired, id: 'q8', name: 'Example-Q8_0.gguf', quantization: '7' },
      {
        ...acquired,
        id: 'missing',
        name: 'Example-Q6_K.gguf',
        storage_missing: ['Example-Q6_K.gguf'],
      },
      {
        ...model,
        id: 'local',
        name: 'Unknown metadata',
        discovered_capabilities: undefined,
      },
    ];
    const [ready, idle] = fixture.registry.deployments;
    fixture.registry.deployments = [
      ready,
      {
        ...idle,
        artifact_id: 'q8',
        profile_snapshot: { ...idle.profile_snapshot!, artifact_id: 'q8' },
      },
      {
        ...idle,
        id: 'missing-weights',
        artifact_id: 'missing',
        profile_snapshot: { ...idle.profile_snapshot!, artifact_id: 'missing' },
      },
    ];
    let catalogRequests = 0;
    await page.route('**/api/catalog/hf?*', (route) => {
      catalogRequests += 1;
      return route.fulfill({
        json: [
          {
            id: longRepo,
            capabilities,
            tags: ['gguf'],
            likes: 5,
            downloads: 12,
          },
          { id: unknownRepo },
        ],
      });
    });

    await page.goto('/#/models/installed');
    const cards = page.locator('[data-model-card]');
    await expect(cards).toHaveCount(2);
    const mixed = page.getByRole('group', { name: longRepo, exact: true });
    const unknown = cards.filter({
      has: page.getByRole('heading', { name: 'Unknown metadata' }),
    });
    await expect(
      mixed.getByText('Image-Text-to-Text', { exact: true }),
    ).toBeVisible();
    await expect(mixed.getByText('GGUF', { exact: true })).toBeVisible();
    await expect(mixed.getByTitle('2 installed quantizations')).toBeVisible();
    await expect(mixed.getByTitle('2 deployments')).toBeVisible();
    await expect(
      mixed.getByTitle('27B parameters (from model name)'),
    ).toBeVisible();
    await expect(mixed.getByText(/Q[468]_/)).toHaveCount(0);
    await expect(mixed.getByText('Architecture', { exact: true })).toHaveCount(
      0,
    );
    await expect(mixed.getByRole('button')).toHaveCount(1);
    await expect(mixed.getByRole('link')).toHaveCount(1);
    expect(catalogRequests).toBe(0);
    await expectUnclipped(mixed);
    await expectUnclipped(unknown);

    const details = mixed.getByRole('link', {
      name: 'Open ' + longRepo,
      exact: true,
    });
    const deploy = mixed.getByRole('button', {
      name: 'Deploy model',
      exact: true,
    });
    await details.focus();
    await page.keyboard.press('Tab');
    await expect(deploy).toBeFocused();
    // Audit the resting colors rather than a partially faded entrance frame.
    await expect
      .poll(() =>
        cards.evaluateAll(
          (elements) =>
            elements.flatMap((element) => element.getAnimations()).length,
        ),
      )
      .toBe(0);
    const results = await new AxeBuilder({ page })
      .include('[data-model-card]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(results.violations).toEqual([]);

    await deploy.click();
    const picker = page.getByRole('dialog', {
      name: 'Choose installed weights',
    });
    await expect(
      picker.getByRole('button', { name: /Example-Q6_K/ }),
    ).toHaveCount(0);
    await expect(
      picker.getByRole('button', { name: /Example-Q4_K_M/ }),
    ).toBeVisible();
    await expect(
      picker.getByRole('button', { name: /AlternateWeights/ }),
    ).toBeVisible();
    await expect(
      picker.getByRole('button', { name: /Example-Q8_0/ }),
    ).toBeVisible();
    await expect(
      page.getByRole('dialog', { name: 'Deploy model', exact: true }),
    ).toHaveCount(0);
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(picker).toBeHidden();
    await expect(deploy).toBeFocused();
    await deploy.click();
    await picker.getByRole('button', { name: /Example-Q8_0/ }).click();
    const setup = page.getByRole('dialog', {
      name: 'Deploy model',
      exact: true,
    });
    await expect(setup).toBeVisible();
    await expect(
      setup.getByRole('textbox', { name: 'Deployment name' }),
    ).toHaveValue('Example-Q8_0');
    expect(
      fixture.writes.filter((write) => write.path === '/api/model-setups'),
    ).toEqual([]);

    await setup.getByRole('button', { name: 'Close deployment panel' }).click();
    await expect(setup).toBeHidden();
    // Any spot on the card except the CTA opens the local detail view.
    await mixed.locator('[data-metric="deployments"]').click();
    await expect(page).toHaveURL(/#\/models\/installed\/model$/);
    await expect(
      page.getByRole('region', { name: 'Installed model details' }),
    ).toBeVisible();

    await page.goto('/#/models/discover');
    await expect(cards).toHaveCount(2);
    await expect(mixed.getByTitle('5 likes')).toBeVisible();
    await expect(mixed.getByTitle('12 downloads')).toBeVisible();
    await expect(mixed.getByText('Popularity', { exact: true })).toHaveCount(0);
    await expect(mixed.getByRole('button')).toHaveCount(0);
    await expect(mixed.getByRole('link')).toHaveCount(1);
    await expectUnclipped(mixed);
    const link = mixed.getByRole('link', {
      name: 'Open ' + longRepo,
      exact: true,
    });
    await link.press('Enter');
    await expect(page).toHaveURL(/#\/models\/repo\/fixture\/.+view=about/);
  });
}

test('Installed card bypasses the picker only when one set of weights is available', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  const repo = 'fixture/Sparrow-7B';
  fixture.registry.models = [
    {
      ...model,
      source: 'huggingface',
      repo,
      name: 'Sparrow-Q4_K_M.gguf',
      quantization: '15',
    },
    {
      ...model,
      id: 'missing',
      source: 'huggingface',
      repo,
      name: 'Sparrow-Q8_0.gguf',
      storage_missing: ['Sparrow-Q8_0.gguf'],
    },
  ];
  await page.goto('/#/models/installed');
  const card = page.getByRole('group', { name: repo, exact: true });
  await expect(card.getByTitle('1 installed quantization')).toBeVisible();
  await expect(card.getByText('Some files missing')).toBeVisible();
  await card.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Choose installed weights' }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole('dialog', { name: 'Deploy model', exact: true })
      .getByRole('textbox', { name: 'Deployment name' }),
  ).toHaveValue('Sparrow-Q4_K_M');
});
