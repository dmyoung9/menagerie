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
    const parentChevron = (await rootFolder
      .locator('svg')
      .first()
      .boundingBox())!;
    const parentStem = (await rootFolder
      .locator('xpath=ancestor::tr')
      .locator('[data-tree-guide="stem"]')
      .boundingBox())!;
    const childChevron = (await nestedFolder
      .locator('svg')
      .first()
      .boundingBox())!;
    const childBranch = (await nestedFolder
      .locator('xpath=ancestor::tr')
      .locator('[data-tree-branch]')
      .boundingBox())!;
    expect(
      Math.abs(parentStem.x - (parentChevron.x + parentChevron.width / 2)),
    ).toBeLessThan(1);
    expect(
      Math.abs(childBranch.y - (childChevron.y + childChevron.height / 2)),
    ).toBeLessThan(1);
    expect(childBranch.x + childBranch.width).toBeLessThan(childChevron.x);
    const fileIcon = (await lastChild
      .locator('.repo-tree-label svg')
      .boundingBox())!;
    const fileBranch = (await lastChild
      .locator('[data-tree-branch]')
      .boundingBox())!;
    expect(
      Math.abs(fileBranch.y - (fileIcon.y + fileIcon.height / 2)),
    ).toBeLessThan(1);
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
    if (width === 1440) {
      const desktop = await rootRow.evaluate((element) => {
        const textBox = (selector: string) => {
          const range = document.createRange();
          range.selectNodeContents(element.querySelector(selector)!);
          return range.getBoundingClientRect();
        };
        const filename = textBox('.repo-tree-label strong');
        const size = textBox('[data-table-stack="meta-end"]');
        const action = element
          .querySelector('[data-table-stack="action"] button')!
          .getBoundingClientRect();
        return {
          lineOffset: size.top - filename.top,
          sizeGap: action.left - size.right,
        };
      });
      expect(Math.abs(desktop.lineOffset)).toBeLessThan(2);
      expect(desktop.sizeGap).toBeGreaterThanOrEqual(8);
    }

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
  const sort = table.getByRole('button', { name: 'Sort files', exact: true });
  await sort.click();
  const picker = page.getByRole('dialog', { name: 'Sort files' });
  await expect(picker).toHaveAttribute('data-swipe-direction', 'down');
  await picker.getByRole('button', { name: 'Size ↓', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(sort).toBeFocused();
  await expect(sort).toContainText('Size ↓');
  await sort.click();
  await expect(
    picker.getByRole('button', { name: 'Size ↓', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await picker.getByRole('button', { name: 'Cancel' }).click();
  await expect(picker).toBeHidden();
  await expect(sort).toContainText('Size ↓');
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

test('phone file tree connects a wrapped bundle to its folder and shard rows', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const prefix = 'UD-Q5_K_XL/';
  const docs = 'README.md';
  const projector = 'mmproj-BF16.gguf';
  const label = 'Qwen-Coder-Huge-Model-Name-Long-Enough-to-Wrap-UD-Q5_K_XL';
  const name = prefix + label;
  const parts = ['00001', '00002'].map(
    (part) => name + '-' + part + '-of-00002.gguf',
  );
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({
      json: {
        repo: 'fixture/folders',
        revision: 'main',
        files: [docs, projector, ...parts].map((part) => ({
          name: part,
          size: part === docs ? 2048 : 4 * 1024 ** 3,
          status: 'not_downloaded',
        })),
        groups: [
          ...[docs, projector].map((file) => ({
            id: file,
            name: file,
            kind: 'standalone',
            required: [file],
            complete: true,
            local_status: { [file]: 'not_downloaded' },
            downloaded_count: 0,
            failed_count: 0,
            downloading_count: 0,
          })),
          {
            id: 'bundle',
            name,
            kind: 'gguf_split',
            complete: true,
            required: parts,
            local_status: Object.fromEntries(
              parts.map((part) => [part, 'not_downloaded']),
            ),
            downloaded_count: 0,
            failed_count: 0,
            downloading_count: 0,
          },
        ],
      },
    }),
  );
  await page.goto('/#/models/repo/fixture/folders?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  await table.getByRole('button', { name: 'Expand UD-Q5_K_XL' }).click();
  const bundle = table.getByRole('button', { name: 'Show files in ' + name });
  await expect(bundle).toBeVisible();
  // Read related geometry in one frame. Expanding a folder can leave a
  // scroll adjustment between separate Playwright boundingBox calls.
  const connection = await bundle.evaluate((button) => {
    const branch = button
      .closest('tr')!
      .querySelector('[data-tree-branch]')!
      .getBoundingClientRect();
    const chevron = button.querySelector('svg')!.getBoundingClientRect();
    return {
      height: button.getBoundingClientRect().height,
      axisDelta: Math.abs(branch.top - (chevron.top + chevron.height / 2)),
      gap: chevron.left - branch.right,
    };
  });
  expect(connection.height).toBeGreaterThan(32);
  expect(connection.axisDelta).toBeLessThan(1);
  expect(connection.gap).toBeGreaterThan(0);
  await bundle.click();
  const expanded = table.getByRole('button', { name: 'Hide files in ' + name });
  await expect(expanded).toBeVisible();
  const shard = table
    .getByText(parts[0], { exact: true })
    .locator('xpath=ancestor::tr');
  const continuation = await shard.evaluate((row) => {
    const stem = row
      .previousElementSibling!.querySelector('[data-tree-guide="stem"]')!
      .getBoundingClientRect();
    const guide = row
      .querySelector('[data-tree-guide="tee"]')!
      .getBoundingClientRect();
    return {
      laneDelta: Math.abs(stem.left - guide.left),
      overlap: stem.bottom - guide.top,
    };
  });
  expect(continuation.laneDelta).toBeLessThan(1);
  expect(continuation.overlap).toBeGreaterThanOrEqual(0);

  const docRow = table
    .getByText(docs, { exact: true })
    .locator('xpath=ancestor::tr');
  const projectorRow = table
    .getByText(projector, { exact: true })
    .locator('xpath=ancestor::tr');
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({ width, height: 800 });
    const geometry = await Promise.all(
      [expanded.locator('xpath=ancestor::tr'), shard, projectorRow, docRow].map(
        (current) =>
          current.evaluate((element) => {
            const getBox = (selector: string) =>
              element.querySelector(selector)!.getBoundingClientRect();
            const type = getBox('[data-table-stack="meta-start"]');
            const quant = getBox('[data-table-stack="meta-middle"]');
            const size = getBox('[data-table-stack="meta-end"]');
            const chip = getBox(
              '[data-table-stack="meta-start"] [data-slot="badge"]',
            );
            const rails = [
              ...element.querySelectorAll('[data-tree-guide]'),
            ].map((line) => line.getBoundingClientRect().right);
            return {
              typeX: type.x,
              quantX: quant.x,
              sizeRight: size.right,
              railRight: Math.max(0, ...rails),
              chipX: chip.x,
              chipRight: chip.right,
            };
          }),
      ),
    );
    const [bundleMeta] = geometry;
    for (const meta of geometry) {
      expect(Math.abs(meta.typeX - bundleMeta.typeX)).toBeLessThan(1);
      if (meta.quantX)
        expect(Math.abs(meta.quantX - bundleMeta.quantX)).toBeLessThan(1);
      expect(Math.abs(meta.sizeRight - bundleMeta.sizeRight)).toBeLessThan(1);
      expect(meta.chipX - meta.railRight).toBeGreaterThanOrEqual(4);
      expect(meta.chipRight).toBeLessThan(meta.quantX || meta.sizeRight);
    }
    const documentation = await docRow
      .getByText('Documentation', { exact: true })
      .evaluate((chip) => {
        const range = document.createRange();
        range.selectNodeContents(chip);
        const bounds = chip.getBoundingClientRect();
        const text = range.getBoundingClientRect();
        return {
          lines: range.getClientRects().length,
          textFits: text.left > bounds.left && text.right < bounds.right,
        };
      });
    expect(documentation.lines).toBe(1);
    expect(documentation.textFits).toBe(true);

    const actionGeometry = await Promise.all(
      [expanded.locator('xpath=ancestor::tr'), projectorRow, docRow].map(
        (current) =>
          current.evaluate((element) => {
            const row = element.getBoundingClientRect();
            const action = element
              .querySelector('[data-table-stack="action"] button')!
              .getBoundingClientRect();
            const title = element
              .querySelector('.repo-tree-label')!
              .getBoundingClientRect();
            const size = element
              .querySelector('[data-table-stack="meta-end"]')!
              .getBoundingClientRect();
            return {
              top: action.top - row.top,
              right: row.right - action.right,
              sizeGap: action.left - size.right,
              titleGap: size.left - title.right,
              sizeTop: size.top - title.top,
              sizeHeight: size.height,
            };
          }),
      ),
    );
    for (const action of actionGeometry) {
      expect(action.top).toBeCloseTo(12, 0);
      expect(action.right).toBeCloseTo(actionGeometry[0].right, 0);
      expect(action.sizeGap).toBeGreaterThanOrEqual(8);
      expect(action.titleGap).toBeGreaterThanOrEqual(8);
      expect(action.sizeTop).toBeCloseTo(4, 0);
      expect(action.sizeHeight).toBeCloseTo(20, 0);
    }

    expect(await table.evaluate((e) => e.parentElement!.scrollWidth)).toBe(
      await table.evaluate((e) => e.parentElement!.clientWidth),
    );
  }
});
