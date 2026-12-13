import { expect, test } from '@playwright/test';

for (const width of [390, 1440]) {
  test(`model suggestions are editable and explain themselves at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      '/iframe.html?id=menagerie-suggest-setup--model-files&viewMode=story',
    );
    const q4 = page.getByRole('checkbox', { name: 'Select Q4_K_M' });
    const q5 = page.getByRole('checkbox', { name: 'Select Q5_K_M' });
    const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
    await expect(q4).not.toBeChecked();
    await suggest.click();
    await expect(q4).toBeChecked();
    await expect(page.locator('tr[data-suggest-state="applied"]')).toHaveCount(
      1,
    );
    await page
      .getByRole('button', { name: 'Why this suggestion for Quantization' })
      .click();
    const sheet = page.getByRole('dialog', { name: 'Why this suggestion?' });
    await expect(sheet).toContainText('8 GB available VRAM');
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await q4.click();
    await q5.click();
    await suggest.click();
    await expect(q4).not.toBeChecked();
    await expect(q5).toBeChecked();
    await expect(page.getByText('Suggested: Q4_K_M')).toBeVisible();
    await expect(page.locator('tr[data-suggest-state="applied"]')).toHaveCount(
      0,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });

  test(`Suggest fills blanks and protects edits and saves at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      '/iframe.html?id=menagerie-suggest-setup--deployment-settings&viewMode=story',
    );
    const context = page.getByRole('textbox', { name: 'Context size' });
    const temperature = page.getByRole('textbox', { name: 'Temperature' });
    const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
    await expect(context).toHaveValue('');
    await suggest.click();
    await expect(context).toHaveValue('8192');
    await expect(temperature).toHaveValue('0.80');
    await expect(
      page.locator('.suggest-input[data-suggest-state="applied"]'),
    ).toHaveCount(3);
    const why = page.getByRole('button', {
      name: 'Why this suggestion for Temperature',
    });
    await why.click();
    const sheet = page.getByRole('dialog', { name: 'Why this suggestion?' });
    await expect(sheet).toContainText('0.80');
    await expect(sheet).toContainText('0.60');
    await sheet.getByRole('button', { name: 'Use suggestion' }).click();
    await expect(temperature).toHaveValue('0.60');
    await expect(sheet).toBeHidden();
    await context.fill('4096');
    await expect(context.locator('..')).not.toHaveAttribute(
      'data-suggest-state',
      'applied',
    );
    await suggest.click();
    await expect(context).toHaveValue('4096');
    await page.getByRole('button', { name: 'Save deployment' }).click();
    await expect(
      page.locator('.suggest-input[data-suggest-state="applied"]'),
    ).toHaveCount(0);
    await suggest.click();
    await expect(context).toHaveValue('4096');
    await expect(temperature).toHaveValue('0.60');
    await expect(
      page.locator('.suggest-input[data-suggest-state="applied"]'),
    ).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  });
}

for (const [theme, action, field] of [
  ['light', 'rgb(113, 57, 197)', 'rgb(244, 237, 255)'],
  ['dark', 'rgb(201, 155, 255)', 'rgb(48, 36, 66)'],
]) {
  test(`the Suggest action and the softer field tint are distinct in ${theme}`, async ({
    page,
  }) => {
    await page.goto(
      `/iframe.html?id=menagerie-suggest-setup--deployment-settings&viewMode=story&globals=theme:${theme}`,
    );
    const button = page.getByRole('button', { name: 'Suggest', exact: true });
    await expect(button).toHaveCSS('background-color', action);
    await button.click();
    await expect(page.getByRole('textbox', { name: 'Context size' })).toHaveCSS(
      'background-color',
      field,
    );
    const save = page.getByRole('button', { name: 'Save deployment' });
    const saveFill = await save.evaluate(
      (node) => getComputedStyle(node).backgroundColor,
    );
    expect(saveFill).not.toBe(action);
  });
}

for (const [story, contentLabel, secondary, primary] of [
  ['model-files', 'Repository files', 'Clear selection', 'Download selected'],
  ['deployment-settings', 'Generation', 'Discard changes', 'Save deployment'],
]) {
  test(`Suggest comes before ${contentLabel} and final actions come after it`, async ({
    page,
  }) => {
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(
        `/iframe.html?id=menagerie-suggest-setup--${story}&viewMode=story`,
      );
      const suggest = page.getByRole('button', {
        name: 'Suggest',
        exact: true,
      });
      const content = page.getByRole('region', { name: contentLabel });
      const actions = page.getByRole('group', { name: 'Final actions' });
      const reset = actions.getByRole('button', { name: secondary });
      const commit = actions.getByRole('button', { name: primary });
      await expect(commit).toBeVisible();
      await expect(
        actions.getByRole('button', { name: 'Suggest' }),
      ).toHaveCount(0);
      expect((await suggest.boundingBox())!.y).toBeLessThan(
        (await content.boundingBox())!.y,
      );
      expect((await actions.boundingBox())!.y).toBeGreaterThan(
        (await content.boundingBox())!.y +
          (await content.boundingBox())!.height,
      );
      await suggest.click();
      await expect(reset).toBeEnabled();
      await reset.click();
      await expect(reset).toBeDisabled();
    }
  });
}
