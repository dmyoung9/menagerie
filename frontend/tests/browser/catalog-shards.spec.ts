import { openPicker, pickOption } from './pick-option';
import { test, expect } from './fixtures';

// Preserve the split/single-variant behavior formerly checked against live
// upstream repositories. Both the supplier listing and download are fixtures.
for (const width of [1440, 390])
  for (const complete of [true, false])
    test(`split variant is ${complete ? 'downloadable' : 'blocked when incomplete'} at ${width}px`, async ({
      page,
      fixture,
    }) => {
      const revision = 'a'.repeat(40);
      const names = [
        'model-7B-BF16-00001-of-00002.gguf',
        'model-7B-BF16-00002-of-00002.gguf',
      ];
      await page.route('**/api/catalog/hf/files?*', (route) =>
        route.fulfill({
          json: {
            revision,
            files: names
              .slice(0, complete ? 2 : 1)
              .map((name) => ({ name, size: 1024 })),
          },
        }),
      );
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      await page.goto('/#/models/discover');
      await page
        .getByRole('textbox', { name: 'Catalog search' })
        .fill('fixture');
      await page.getByRole('button', { name: 'Search catalog' }).click();
      await expect(
        page.getByLabel('Open fixture/model supplier page', { exact: true }),
      ).toHaveAttribute('href', 'https://huggingface.co/fixture/model');
      await page.getByRole('button', { name: 'Choose variant' }).click();
      const dialog = page.getByRole('dialog');
      await expect(
        dialog.getByRole('radio', { name: /model-7B-BF16\.gguf/ }),
      ).toBeChecked();
      await expect(dialog.getByRole('radio')).toHaveCount(1);
      await expect(
        dialog.getByText(`${complete ? 2 : 1} of 2 shards`, { exact: true }),
      ).toBeVisible();
      expect(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      const download = dialog.getByRole('button', {
        name: 'Download',
        exact: true,
      });
      if (complete) {
        await expect(
          dialog.getByText('2 files included', { exact: true }),
        ).toBeVisible();
        await expect(download).toBeEnabled();
        await download.click();
        await expect(dialog).toBeHidden();
        await page.getByRole('button', { name: 'View downloads' }).click();
        await expect(page).toHaveURL(/#\/models\/downloads$/);
        expect(
          fixture.writes.find((entry) => entry.path === '/api/downloads')?.body,
        ).toMatchObject({
          repo: 'fixture/model',
          revision,
          filename: names[0],
        });
      } else {
        await expect(download).toBeDisabled();
        await expect(
          dialog.getByText(
            'The supplier listing is missing shards. This variant cannot be downloaded.',
          ),
        ).toBeVisible();
        expect(
          fixture.writes.filter((entry) => entry.path === '/api/downloads'),
        ).toEqual([]);
      }
    });

test('selects the recommended multimodal companion on the first download', async ({
  page,
  fixture,
}) => {
  const projector = 'mmproj-omni-Q8_0.gguf';
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [
          { name: 'fixture-Q4_K_M.gguf', size: 1024 },
          { name: projector, size: 512 },
        ],
        capabilities: {
          input: ['text', 'image', 'video', 'audio'],
          output: ['text', 'audio'],
          evidence: [],
          dependencies: [
            {
              name: projector,
              size: 512,
              matched_weights: ['fixture-Q4_K_M.gguf'],
              match_reason: 'Matching model filename',
            },
          ],
        },
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', projector);
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(
    fixture.writes.find((entry) => entry.path === '/api/downloads')?.body,
  ).toMatchObject({ projector });
});

test('advertises published capabilities but never guesses between matching companions', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf?q=*', (route) =>
    route.fulfill({
      json: [
        {
          id: 'fixture/model',
          tags: ['gguf'],
          capabilities: {
            input: ['text', 'image'],
            output: ['audio'],
            decision_model: false,
          },
        },
      ],
    }),
  );
  const variant = 'fixture-Q4_K_M.gguf';
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [{ name: variant, size: 1024 }],
        capabilities: {
          input: ['text', 'image'],
          output: ['audio'],
          evidence: [],
          dependencies: ['F16', 'Q8_0'].map((precision) => ({
            name: `mmproj-fixture-${precision}.gguf`,
            size: 512,
            matched_weights: [variant],
            match_reason: 'Matching model filename',
          })),
        },
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await expect(page.getByText('Image input', { exact: true })).toBeVisible();
  await expect(page.getByText('Audio output', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', '');
  await expect(
    dialog.getByText(/Several files match this variant/),
  ).toBeVisible();
});

test('a draft head is optional and can be downloaded separately from the projector selection', async ({
  page,
  fixture,
}) => {
  const target = 'fixture-Q4_K_M.gguf';
  const projector = 'mmproj-fixture-Q8_0.gguf';
  const head = 'mtp-fixture-Q8_0.gguf';
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [
          { name: target, size: 1024 },
          { name: projector, size: 512 },
          { name: head, size: 256, role: 'draft-head' },
        ],
        capabilities: {
          input: ['text', 'image'],
          evidence: [],
          dependencies: [
            {
              name: projector,
              size: 512,
              kind: 'projector',
              matched_weights: [target],
            },
            {
              name: head,
              size: 256,
              kind: 'draft-head',
              matched_weights: [target],
              status: 'header-confirmed',
            },
          ],
        },
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', projector);
  const draft = dialog.getByLabel('MTP draft head (optional)');
  await expect(draft).toHaveAttribute('data-value', '');
  await pickOption(draft, head);
  await pickOption(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
    '',
  );
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  await expect(dialog).toBeHidden();
  const body = fixture.writes.find(
    (entry) => entry.path === '/api/downloads',
  )?.body;
  expect(body).toMatchObject({ filename: target, draft: head });
  expect(body).not.toHaveProperty('projector');
});

test('lists nonstandard and unknown quant builds by exact path, without inventing choices', async ({
  page,
  fixture,
}) => {
  const files = [
    { name: 'Q4_K_M/model.gguf', size: 1024 },
    { name: 'silver-build.gguf', size: 2048, quantization: 'IQ4_XS' },
    { name: 'custom-artifact.gguf', size: 3072 },
    { name: 'export/vision-projector.gguf', size: 512, role: 'projector' },
    // The picker shows the filter only when there are more than six builds.
    ...['Q2_K', 'Q3_K_M', 'Q5_K_M', 'Q6_K'].map((quant, index) => ({
      name: `comparison/model-${quant}.gguf`,
      size: 4096 + index * 1024,
    })),
  ];
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files,
        capabilities: {
          input: ['text', 'image'],
          evidence: [],
          dependencies: [
            {
              name: files[3].name,
              size: 512,
              kind: 'projector',
              status: 'header-confirmed',
              matched_weights: [files[1].name],
              match_reason: 'Matching model filename',
            },
          ],
        },
      },
    }),
  );
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio')).toHaveCount(7);
  await expect(
    dialog.getByRole('radio', { name: /Q4_K_M\/model\.gguf/ }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('radio', { name: /silver-build.*IQ4_XS.*GGUF header/ }),
  ).toBeVisible();
  const unknown = dialog.getByRole('radio', {
    name: /custom-artifact.*Quant not identified/,
  });
  await unknown.check();
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveCount(0);
  await dialog
    .getByRole('textbox', { name: 'Filter builds' })
    .fill('silver IQ4-XS');
  await expect(dialog.getByRole('radio')).toHaveCount(1);
  await dialog.getByRole('radio', { name: /silver-build/ }).check();
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', files[3].name);
  expect(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
    true,
  );
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  const body = fixture.writes.find((w) => w.path === '/api/downloads')?.body;
  expect(body).toMatchObject({
    filename: files[1].name,
    projector: files[3].name,
  });
});

test('recommends a build for the sampled GPU and lets you override it', async ({
  page,
  fixture,
}) => {
  const gib = 1024 ** 3;
  const larger = 'model-Q6_K.gguf';
  const picked = 'model-Q4_K_M.gguf';
  const projector = 'mmproj-model.gguf';
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [
          { name: larger, size: 8 * gib },
          { name: picked, size: 6 * gib },
          { name: projector, size: gib, role: 'projector' },
        ],
        capabilities: {
          input: ['text', 'image'],
          evidence: [],
          dependencies: [
            { name: projector, size: gib, matched_weights: [larger, picked] },
          ],
        },
      },
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio').first()).toHaveAccessibleName(
    /Q4_K_M.*Recommended for this GPU/,
  );
  await expect(dialog.getByRole('radio', { name: /Q4_K_M/ })).toBeChecked();
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', projector);
  await expect(
    dialog.getByText(/Long contexts or added companions/),
  ).toBeVisible();
  expect(fixture.writes).toEqual([]);
  if (process.env.MENAGERIE_PICKER_CAPTURE)
    await dialog.screenshot({ path: process.env.MENAGERIE_PICKER_CAPTURE });
  await dialog.getByRole('radio', { name: /Q6_K/ }).check();
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  expect(
    fixture.writes.find((entry) => entry.path === '/api/downloads')?.body,
  ).toMatchObject({ filename: larger, projector });
});

test('does not preselect a build from stale hardware readings', async ({
  page,
  fixture,
}) => {
  fixture.host.stale = true;
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [
          { name: 'model-Q4_K_M.gguf', size: 6 * 1024 ** 3 },
          { name: 'model-Q6_K.gguf', size: 8 * 1024 ** 3 },
        ],
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await page.getByRole('button', { name: 'Choose variant' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.locator('input[type=radio]:checked')).toHaveCount(0);
  await expect(
    dialog.getByRole('button', { name: 'Download', exact: true }),
  ).toBeDisabled();
  await dialog.getByRole('radio', { name: /Q4_K_M/ }).check();
  await expect(
    dialog.getByRole('button', { name: 'Download', exact: true }),
  ).toBeEnabled();
});

test('a projector explicitly matched to other weights is not offered for this build', async ({
  page,
}) => {
  const variant = 'fixture-Q4_K_M.gguf';
  const other = 'fixture-Q8_0.gguf';
  const correct = 'mmproj-this-model.gguf';
  const wrong = 'mmproj-other-model.gguf';
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'a'.repeat(40),
        files: [
          { name: variant, size: 1024 },
          { name: other, size: 1200 },
        ],
        capabilities: {
          input: ['text', 'image'],
          evidence: [],
          dependencies: [
            {
              name: correct,
              size: 128,
              kind: 'projector',
              matched_weights: [variant],
            },
            {
              name: wrong,
              size: 128,
              kind: 'projector',
              matched_weights: [other],
            },
          ],
        },
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('button', { name: 'Choose variant' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: /fixture-Q4_K_M/ }).check();
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', correct);
  await expect(
    (
      await openPicker(
        dialog.getByRole('button', {
          name: 'Multimodal projector',
          exact: true,
        }),
      )
    ).filter({
      hasText: /mmproj-other-model/,
    }),
  ).toHaveCount(0);
  await page.keyboard.press('Escape');
  await dialog.getByRole('radio', { name: /fixture-Q8_0/ }).check();
  await expect(
    dialog.getByRole('button', { name: 'Multimodal projector', exact: true }),
  ).toHaveAttribute('data-value', wrong);
  await expect(
    (
      await openPicker(
        dialog.getByRole('button', {
          name: 'Multimodal projector',
          exact: true,
        }),
      )
    ).filter({
      hasText: /mmproj-this-model/,
    }),
  ).toHaveCount(0);
});

test('Safetensors picker uses published bundle members and refuses missing indexed shards', async ({
  page,
  fixture,
}) => {
  const shards = [
    'model-00001-of-00002.safetensors',
    'model-00002-of-00002.safetensors',
  ];
  const required = ['config.json', 'model.safetensors.index.json', ...shards];
  let incomplete = true;
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision: 'b'.repeat(40),
        files: [...required, 'adapter_model.safetensors']
          .filter((name) => !incomplete || name !== shards[1])
          .map((name) => ({ name, size: 1024 })),
        bundle_map: { 'Model snapshot': required },
      },
    }),
  );
  await page.goto('/#/models/discover');
  await page.getByRole('button', { name: 'Choose variant' }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('button', { name: 'Download', exact: true }),
  ).toBeDisabled();
  await expect(
    dialog.getByText('The published snapshot is missing required files'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  incomplete = false;
  await page.getByRole('button', { name: 'Choose variant' }).first().click();
  await expect(dialog.getByText('4 files included')).toBeVisible();
  await dialog.getByText('4 files included').click();
  await expect(dialog.getByText(shards[1], { exact: true })).toBeVisible();
  await expect(dialog.getByText('adapter_model.safetensors')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Download', exact: true }).click();
  await expect
    .poll(
      () =>
        fixture.writes.find((write) => write.path === '/api/downloads')?.body,
    )
    .toMatchObject({
      revision: 'b'.repeat(40),
      filename: '__safetensors__',
    });
});
