import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { test, expect, openCard, chooseDiscoverVariant } from './fixtures';

async function primaryColors(page: Page) {
  return page.evaluate(() => {
    const sample = document.createElement('span');
    sample.style.backgroundColor = 'var(--primary)';
    sample.style.color = 'var(--primary-foreground)';
    document.body.append(sample);
    const style = getComputedStyle(sample);
    const colors = {
      background: style.backgroundColor,
      foreground: style.color,
    };
    sample.remove();
    return colors;
  });
}

async function expectPrimary(
  button: Locator,
  colors: Awaited<ReturnType<typeof primaryColors>>,
) {
  await expect(button).toHaveAttribute('aria-pressed', 'true');
  await expect(button).toHaveCSS('background-color', colors.background);
  await expect(button).toHaveCSS('color', colors.foreground);
}

for (const width of [1440, 576, 320]) {
  test(`catalog selects exact builds by keyboard and highlights only the chosen row at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/catalog/hf/files?*', (route) =>
      route.fulfill({
        json: {
          revision: 'fixture-primary-commit',
          bundle_map: {
            'Model snapshot': ['config.json', 'model.safetensors'],
          },
          files: [
            'model-7B-Q4_K_M.gguf',
            'model-7B-Q4_K_S.gguf',
            'model-14B-Q8_0.gguf',
            'model.safetensors',
            'config.json',
          ].map((name) => ({ name, size: 1024 })),
        },
      }),
    );
    await page.goto('/#/models/discover');
    await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await chooseDiscoverVariant(page);
    const dialog = page.getByRole('dialog');
    const colors = await primaryColors(page);
    const medium = dialog.getByRole('radio', { name: /model-7B-Q4_K_M\.gguf/ });
    const small = dialog.getByRole('radio', { name: /model-7B-Q4_K_S\.gguf/ });
    const safetensors = dialog.getByRole('radio', {
      name: /Complete safetensors snapshot/,
    });
    const download = dialog.getByRole('button', {
      name: 'Download',
      exact: true,
    });
    await medium.focus();
    await page.keyboard.press('Space');
    await expect(medium).toBeChecked();
    await expect(
      dialog.locator('label').filter({
        has: page.getByRole('radio', { name: /model-7B-Q4_K_M\.gguf/ }),
      }),
    ).toHaveCSS('border-top-color', colors.background);
    await expect(small).not.toBeChecked();
    await expect(
      dialog.locator('label').filter({
        has: page.getByRole('radio', { name: /model-7B-Q4_K_S\.gguf/ }),
      }),
    ).not.toHaveCSS('border-top-color', colors.background);
    await safetensors.check();
    await expect(safetensors).toBeChecked();
    await expect(medium).not.toBeChecked();
    await expect(
      dialog.locator('label').filter({
        has: page.getByRole('radio', {
          name: /Complete safetensors snapshot/,
        }),
      }),
    ).toHaveCSS('border-top-color', colors.background);
    await expect(download).toBeEnabled();
    await expect(download).toHaveCSS('opacity', '1');
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`primary-catalog-variant-${width}.png`),
    });
    await download.click();
    await expect(dialog).toBeHidden();
    expect(
      fixture.writes.find((w) => w.path === '/api/downloads')?.body,
    ).toMatchObject({
      repo: 'fixture/model',
      revision: 'fixture-primary-commit',
      filename: '__safetensors__',
    });
  });

  test(`declarations are editable only in their own checklist at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    fixture.registry.deployments.find((d) => d.id === 'idle')!.catalog = {
      model: {
        capabilities: {
          tools: true,
          input: ['text'],
          output: ['text'],
          reasoning: { supported: true },
        },
      },
      reasoning: {
        presets: [
          { id: 'default', enabled: true, body: {} },
          {
            id: 'instant',
            enabled: true,
            body: { chat_template_kwargs: { enable_thinking: false } },
          },
        ],
      },
    };
    await page.goto('/#/deployments/idle/configuration');
    await openCard(page, 'model');
    await openCard(page, 'variants');
    const strip = page.getByRole('region', {
      name: 'Model capabilities',
      exact: true,
    });
    const panel = page.getByRole('region', {
      name: 'Modality declarations',
      exact: true,
    });
    await expect(strip).toBeVisible();
    await expect(panel).toHaveCount(0);
    const open = page.getByRole('button', {
      name: 'Client declarations',
      exact: true,
    });
    await open.click();
    const dialog = page.getByRole('dialog', {
      name: 'Client declarations',
      exact: true,
    });
    const inputs = panel.getByRole('group', {
      name: 'Input modalities',
      exact: true,
    });
    const text = inputs.getByRole('checkbox', { name: 'Text', exact: true });
    const image = inputs.getByRole('checkbox', { name: 'Images', exact: true });
    await expect(text).toBeChecked();
    await expect(text).toBeDisabled();
    await image.focus();
    await page.keyboard.press('Space');
    await expect(image).toBeChecked();
    await expect(text).toBeEnabled();
    await text.uncheck();
    await expect(image).toBeDisabled();
    await page.screenshot({
      path: testInfo.outputPath(`client-declarations-${width}.png`),
    });
    await dialog
      .getByRole('button', { name: 'Close dialog', exact: true })
      .click();
    await expect(panel).toHaveCount(0);
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await openCard(page, 'model');
    await open.click();
    await expect(text).toBeChecked();
    await expect(image).not.toBeChecked();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
  });

  test(`installed quantization choices use primary color without icons at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    fixture.registry.models = ['Q4_K_M', 'Q4_K_S', 'Q8_0'].map((quant, i) => ({
      ...fixture.registry.models[0],
      id: `model-${i}`,
      name: `Example-${quant}.gguf`,
      repo: 'example/model',
      quantization: quant,
    }));
    await page.goto('/#/models/installed');
    await page
      .getByRole('link', { name: 'Open example/model', exact: true })
      .first()
      .click();
    // The detail page can put a variant underneath the previous Details button.
    // Compare resting colors, not the intentional hover color.
    await page.mouse.move(0, 0);
    const dialog = page.getByRole('region', {
      name: 'Installed model details',
    });
    const quants = dialog.getByRole('group', {
      name: 'Installed quant',
      exact: true,
    });
    const suffixes = dialog.getByRole('group', {
      name: 'Installed suffix',
      exact: true,
    });
    const colors = await primaryColors(page);
    await expect(quants.locator('svg')).toHaveCount(0);
    await expect(suffixes.locator('svg')).toHaveCount(0);
    await expectPrimary(
      quants.getByRole('button', { name: 'Q4_K', exact: true }),
      colors,
    );
    await expectPrimary(
      suffixes.getByRole('button', { name: 'M', exact: true }),
      colors,
    );
    await suffixes.getByRole('button', { name: 'S', exact: true }).click();
    await page.mouse.move(0, 0);
    await expectPrimary(
      suffixes.getByRole('button', { name: 'S', exact: true }),
      colors,
    );
    const q8 = quants.getByRole('button', { name: 'Q8_0', exact: true });
    await q8.focus();
    await page.keyboard.press('Space');
    await expectPrimary(q8, colors);
    await expectPrimary(
      suffixes.getByRole('button', { name: 'No suffix', exact: true }),
      colors,
    );
    await expect(
      suffixes.getByRole('button', { name: 'S', exact: true }),
    ).toBeDisabled();
    await expect(
      quants.getByRole('button', { name: 'F32', exact: true }),
    ).toBeDisabled();
    await expect(
      quants.getByRole('button', { name: 'Q4_K', exact: true }),
    ).not.toHaveCSS('background-color', colors.background);
    await page.screenshot({
      path: testInfo.outputPath(`primary-quantization-${width}.png`),
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });
}
