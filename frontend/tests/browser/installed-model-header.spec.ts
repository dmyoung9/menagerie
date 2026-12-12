import { test, expect } from './fixtures';

const repo = 'example-labs/sparrow-vision-8B-GGUF';
const revision = 'a'.repeat(40);

for (const width of [320, 1200]) {
  test(`installed detail header uses the compact identity and installed actions at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const model = fixture.registry.models[0];
    Object.assign(model, {
      name: 'Sparrow 8B Q4_K_M',
      quantization: 'Q4_K_M',
      source: 'huggingface',
      repo,
      source_revision: revision,
      metadata: { pipeline_tag: 'image-text-to-text' },
    });
    fixture.registry.models.push({
      ...model,
      id: 'model-q8',
      name: 'Sparrow 8B Q8_0',
      quantization: 'Q8_0',
      local_path: '/models/example-q8.gguf',
    });
    const checked: string[] = [];
    await page.route('**/api/models/*/upstream-update', (route) => {
      checked.push(new URL(route.request().url()).pathname.split('/')[3]);
      return route.fulfill({
        json: {
          status: 'up_to_date',
          reason: null,
          ref: 'main',
          installed_revision: revision,
          upstream_revision: revision,
          files: [],
          reuse_bytes: 0,
          download_bytes: 0,
        },
      });
    });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'share', { value: undefined });
    });
    await page.goto('/#/models/installed/model');
    const header = page.locator('.installed-hero');
    await expect(
      header.getByRole('heading', { name: 'sparrow-vision-8B-GGUF' }),
    ).toBeVisible();
    await expect(header.getByText('example-labs')).toBeVisible();
    await expect(header.getByText('Image-Text-to-Text')).toBeVisible();
    await expect(header.getByText('GGUF', { exact: true })).toBeVisible();
    await expect(
      header.getByRole('button', { name: 'Copy', exact: true }),
    ).toBeVisible();
    const explore = header.getByRole('button', { name: 'Explore repository' });
    const update = header.getByRole('button', { name: 'Check for updates' });
    const deploy = header.getByRole('button', { name: 'Deploy model' });
    await expect(explore).toBeVisible();
    await expect(update).toBeVisible();
    await expect(deploy.getByText('Deploy model')).toBeVisible();
    const actionHeights = await header
      .locator('.repository-hero-actions button')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getBoundingClientRect().height),
      );
    expect(actionHeights).toEqual([28, 28, 28, 28]);
    if (width === 320) {
      await expect(explore.getByText('Explore repository')).toBeHidden();
      await expect(update.getByText('Check for updates')).toBeHidden();
    } else {
      await expect(explore.getByText('Explore repository')).toBeVisible();
      await expect(update.getByText('Check for updates')).toBeVisible();
    }
    await expect(header.locator('[data-metric="quantizations"]')).toHaveText(
      /2/,
    );
    await expect(header).not.toContainText(/selected|revision|Q4_K_M|Q8_0/);
    await deploy.click();
    const picker = page.getByRole('dialog', {
      name: 'Choose installed weights',
    });
    await expect(
      picker.getByRole('button', { name: /Sparrow 8B Q4_K_M/ }),
    ).toBeVisible();
    await expect(
      picker.getByRole('button', { name: /Sparrow 8B Q8_0/ }),
    ).toBeVisible();
    await picker.getByRole('button', { name: 'Cancel' }).click();
    await expect(picker).toBeHidden();
    await update.click();
    const results = page.getByRole('region', { name: 'Model update results' });
    await expect(results.getByText('Up to date', { exact: true })).toHaveCount(
      2,
    );
    expect(checked.sort()).toEqual(['model', 'model-q8']);
    await expect(results.getByText(/Sparrow 8B Q8_0/)).toBeVisible();
    expect(fixture.writes).toEqual([]);
    await explore.click();
    await expect(page).toHaveURL(
      new RegExp('models/repo/' + repo + '\\?revision=' + revision),
    );
    await page.getByRole('link', { name: 'Back to models' }).click();
    await expect(page).toHaveURL(/models\/installed\/model$/);
  });
}
