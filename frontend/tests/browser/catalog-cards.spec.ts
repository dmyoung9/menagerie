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
    await card.evaluate(
      (element) =>
        Array.from(
          element.querySelectorAll(
            'h2, dl, [data-slot=card-footer], button, a',
          ),
        ).every((child) => {
          const bounds = child.getBoundingClientRect();
          const tile = element.getBoundingClientRect();
          return bounds.left >= tile.left && bounds.right <= tile.right + 1;
        }) && element.clientWidth >= element.scrollWidth,
    ),
  ).toBe(true);
}

for (const width of [1440, 320]) {
  test(`Installed and Discover cards keep facts and actions readable at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const model = fixture.registry.models[0];
    fixture.registry.models = [
      {
        ...model,
        name: 'Example-Q4_K_M.gguf',
        source: 'huggingface',
        repo: longRepo,
        source_revision: revision,
        discovered_capabilities: capabilities,
      },
      {
        ...model,
        id: 'q8',
        name: 'Example-Q8_0.gguf',
        size_bytes: undefined,
        source: 'huggingface',
        repo: longRepo,
        source_revision: revision,
        discovered_capabilities: { input: ['text'], output: ['audio'] },
      },
      {
        ...model,
        id: 'local',
        name: 'Unknown metadata',
        discovered_capabilities: undefined,
      },
    ];
    await page.route('**/api/catalog/hf?*', (route) =>
      route.fulfill({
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
      }),
    );
    await page.route('**/api/catalog/hf/readme?*', (route) => {
      const params = new URL(route.request().url()).searchParams;
      return route.fulfill({
        json: {
          repo: params.get('repo'),
          revision: params.get('revision'),
          content: '# Pinned publisher documentation',
        },
      });
    });

    await page.goto('/#/models/installed');
    const cards = page.locator('[data-model-card]');
    const mixed = cards.filter({
      has: page.getByRole('heading', { name: longRepo }),
    });
    const unknown = cards.filter({
      has: page.getByRole('heading', { name: 'Unknown metadata' }),
    });
    await expect(mixed).not.toContainText(/\d+ installed/);
    await expect(mixed.getByTitle(/^Likely GPU fit/)).toHaveText(
      /Q4_K_M.*Likely GPU fit/,
    );
    await expect(mixed.getByTitle(/^Fit estimate unavailable/)).toHaveText(
      /Q8_0.*Fit estimate unavailable/,
    );
    await expect(mixed.locator('.model-tile-icon')).toHaveAttribute(
      'data-tone',
      'vision',
    );
    await expect(mixed.getByText('Image input', { exact: true })).toBeVisible();
    await expect(
      mixed.getByText('Audio output', { exact: true }),
    ).toBeVisible();
    await expect(
      mixed.getByText('Typed decisions', { exact: true }),
    ).toBeVisible();
    await expect(unknown.locator('.model-tile-icon')).toHaveAttribute(
      'data-tone',
      'neutral',
    );
    await expect(unknown.getByText('Not listed')).toBeVisible();
    await expect(
      unknown.getByRole('button', { name: 'Publisher model card' }),
    ).toHaveCount(0);
    await expectUnclipped(mixed);
    await expectUnclipped(unknown);

    const shortcuts = mixed.locator('.model-tile-shortcuts');
    const details = shortcuts.getByRole('button', {
      name: 'Details',
      exact: true,
    });
    await mixed.getByRole('button', { name: 'Choose variant' }).focus();
    await page.keyboard.press('Tab');
    await expect(details).toBeFocused();
    const bounds = await shortcuts.boundingBox();
    const lastAction = await mixed
      .getByRole('link', { name: /supplier page/ })
      .boundingBox();
    expect(lastAction?.y).toBe(bounds?.y);
    const footer = await mixed.locator('[data-slot=card-footer]').boundingBox();
    expect(
      footer!.x + footer!.width - (bounds!.x + bounds!.width),
    ).toBeLessThan(20);
    const results = await new AxeBuilder({ page })
      .include('[data-model-card]')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(results.violations).toEqual([]);
    await expect(
      mixed.getByRole('link', { name: /supplier page/ }),
    ).toHaveAttribute('href', `https://huggingface.co/${longRepo}`);
    await shortcuts
      .getByRole('button', { name: 'Publisher model card' })
      .click();
    await expect(page).toHaveURL(/#\/models\/installed\/model$/);
    await expect(
      page.getByRole('heading', { name: 'Pinned publisher documentation' }),
    ).toBeVisible();
    await expect(page.getByText(revision, { exact: true })).toBeVisible();

    await page.goto('/#/models/discover');
    await expect(cards).toHaveCount(2);
    await expect(mixed.locator('.model-tile-icon')).toHaveAttribute(
      'data-tone',
      'vision',
    );
    await expect(mixed.getByText('5 likes · 12 downloads')).toBeVisible();
    await expect(
      mixed.getByText('Audio output', { exact: true }),
    ).toBeVisible();
    await expect(
      cards
        .filter({ has: page.getByRole('heading', { name: unknownRepo }) })
        .locator('.model-tile-icon'),
    ).toHaveAttribute('data-tone', 'neutral');
    await expect(
      mixed.getByRole('button', { name: 'Choose variant' }),
    ).toBeVisible();
    await expectUnclipped(mixed);
    await mixed.getByRole('button', { name: 'Explore model' }).click();
    await expect(page).toHaveURL(/#\/models\/repo\/fixture\/.+view=about/);
  });
}
