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
    const lastChild = table.getByRole('row').filter({
      has: page.getByRole('checkbox', {
        name: 'Select decoders/dong/model.safetensors',
        exact: true,
      }),
    });
    const firstChild = table.getByRole('row').filter({
      has: page.getByRole('checkbox', {
        name: 'Select decoders/dong/config.json',
        exact: true,
      }),
    });
    const remainingFolder = table.getByRole('row').filter({
      has: page.getByRole('button', {
        name: 'Expand decoders/other',
        exact: true,
      }),
    });
    await expect(firstChild.locator('[data-tree-guide="tee"]')).toHaveCount(1);
    await expect(lastChild.locator('[data-tree-guide="elbow"]')).toHaveCount(1);
    const trunk = lastChild.locator('[data-tree-guide="trunk"]');
    const end = remainingFolder.locator('[data-tree-guide="elbow"]');
    const trunkBox = (await trunk.boundingBox())!;
    const endBox = (await end.boundingBox())!;
    expect(Math.abs(trunkBox.x - endBox.x)).toBeLessThan(1);
    expect(trunkBox.y + trunkBox.height).toBeGreaterThanOrEqual(endBox.y);
    const rootRow = table.getByRole('row').filter({
      has: page.getByRole('checkbox', {
        name: 'Select config.json',
        exact: true,
      }),
    });
    await expect(rootRow.locator('[data-tree-guide]')).toHaveCount(0);

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test('phone Files keeps names readable and row actions inside the viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/#/models/repo/fixture/folders?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  const name = table.getByText('.gitattributes', { exact: true });
  const row = table
    .getByRole('row')
    .filter({ has: page.getByText('.gitattributes', { exact: true }) });
  const chip = row.getByText('Other', { exact: true });
  const download = row.getByRole('button', { name: 'Download .gitattributes' });
  await expect(download).toBeVisible();
  const nameBox = (await name.boundingBox())!;
  const chipBox = (await chip.boundingBox())!;
  const actionBox = (await download.boundingBox())!;
  expect(nameBox.width).toBeGreaterThan(75);
  expect(nameBox.height).toBeLessThan(26);
  const rowBox = (await row.boundingBox())!;
  expect(chipBox.y - (nameBox.y + nameBox.height)).toBeGreaterThanOrEqual(4);
  expect(Math.abs(chipBox.x - nameBox.x)).toBeLessThan(1);
  expect(nameBox.y - rowBox.y).toBeGreaterThanOrEqual(10);
  expect(
    rowBox.y + rowBox.height - (chipBox.y + chipBox.height),
  ).toBeGreaterThanOrEqual(10);
  expect(actionBox.x + actionBox.width).toBeLessThan(360);
  expect(actionBox.width).toBeGreaterThanOrEqual(44);
  expect(await table.evaluate((e) => e.parentElement!.scrollWidth)).toBe(
    await table.evaluate((e) => e.parentElement!.clientWidth),
  );
  await table
    .getByRole('combobox', { name: 'Sort files' })
    .selectOption('size:desc');
  await expect(table.getByRole('combobox', { name: 'Sort files' })).toHaveValue(
    'size:desc',
  );
  await row.getByRole('checkbox', { name: 'Select .gitattributes' }).check();
  await expect(
    page.getByRole('button', { name: 'Download selected' }),
  ).toBeEnabled();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(
    table.getByRole('button', { name: 'Sort by Type' }),
  ).toBeVisible();
  expect(
    Math.abs((await chip.boundingBox())!.y - (await name.boundingBox())!.y),
  ).toBeLessThan(10);
  await expect(
    row.getByRole('checkbox', { name: 'Select .gitattributes' }),
  ).toBeChecked();
});
