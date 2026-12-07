import { test, expect } from './fixtures';

for (const width of [1440, 360]) {
  test(`folder depth stays in the filename column at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto('/#/models/repo/fixture/folders?revision=main');
    const table = page.getByRole('table', { name: 'Repository files' });
    const folder = table.getByRole('button', {
      name: 'Expand decoders',
      exact: true,
    });
    await folder.click();
    const subfolder = table.getByRole('button', {
      name: 'Expand decoders/dong',
      exact: true,
    });
    await subfolder.focus();
    await subfolder.press('Space');
    await expect(
      table.getByRole('button', {
        name: 'Collapse decoders/dong',
        exact: true,
      }),
    ).toBeFocused();

    const getCheckbox = (name: string) =>
      table.getByRole('checkbox', { name, exact: true });
    const header = getCheckbox('Select all visible files');
    const root = getCheckbox('Select config.json');
    const nested = getCheckbox('Select decoders/dong/config.json');
    const headerX = (await header.boundingBox())!.x;
    expect(Math.abs((await root.boundingBox())!.x - headerX)).toBeLessThan(1);
    expect(Math.abs((await nested.boundingBox())!.x - headerX)).toBeLessThan(1);

    const rootName = table.locator('[title="config.json"]');
    const nestedName = table.locator('[title="decoders/dong/config.json"]');
    expect((await nestedName.boundingBox())!.x).toBeGreaterThan(
      (await rootName.boundingBox())!.x + 18,
    );
    const rootFolder = table.getByRole('button', {
      name: 'Collapse decoders',
      exact: true,
    });
    const nestedFolder = table.getByRole('button', {
      name: 'Collapse decoders/dong',
      exact: true,
    });
    expect((await nestedFolder.boundingBox())!.x).toBeGreaterThan(
      (await rootFolder.boundingBox())!.x + 9,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}
