import { test, expect } from './fixtures';

test('Models Suggest waits for the pinned card, selects required groups, and preserves explicit selection', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  const pin = 'c'.repeat(40);
  const repo = 'fixture/download-bundle';
  const shard = 'model-Q4_K_M-00001-of-00002.gguf';
  const otherShard = 'model-Q4_K_M-00002-of-00002.gguf';
  const projector = 'mmproj-model-Q8_0.gguf';
  const draft = 'mtp-model-Q4_K_M.gguf';
  const alternative = 'model-Q5_K_M.gguf';
  fixture.registry.runtimes[0].capabilities!.schema!.mmproj = {
    type: 'string',
    label: 'Projector',
  };
  let openCard!: () => void;
  const barrier = new Promise<void>((resolve) => {
    openCard = resolve;
  });
  await page.route('**/api/catalog/hf/readme?*', async (route) => {
    await barrier;
    await route.fulfill({
      json: {
        repo,
        revision: pin,
        content: `For vision, \`${shard}\` requires the projector \`${projector}\`.\nThe draft head \`${draft}\` is optional.`,
      },
    });
  });
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({
      json: {
        repo,
        revision: pin,
        files: [shard, otherShard, projector, draft, alternative].map(
          (name) => ({
            name,
            size: 100 * 1024 * 1024,
            status: 'not_downloaded',
          }),
        ),
        groups: [
          {
            id: 'split-q4',
            name: 'model-Q4_K_M',
            kind: 'gguf_split',
            required: [shard, otherShard],
          },
          {
            id: projector,
            name: projector,
            kind: 'companion',
            required: [projector],
          },
          { id: draft, name: draft, kind: 'companion', required: [draft] },
          {
            id: alternative,
            name: alternative,
            kind: 'standalone',
            required: [alternative],
          },
        ].map((group) => ({
          ...group,
          complete: true,
          local_status: {},
          downloaded_count: 0,
          failed_count: 0,
          downloading_count: 0,
        })),
        dependencies: [
          {
            name: projector,
            size: 100 * 1024 * 1024,
            kind: 'projector',
            matched_weights: [shard, otherShard],
          },
          {
            name: draft,
            size: 100 * 1024 * 1024,
            kind: 'draft-head',
            status: 'header-confirmed',
            matched_weights: [shard, otherShard],
          },
        ],
      },
    }),
  );
  await page.route('**/api/setup-suggestions/card?*', (route) =>
    route.fulfill({
      json: {
        method: 'rules',
        helper: 'ready',
        download_bytes: 105454432,
        hints: [
          {
            key: 'quant',
            value: 'Q4_K_M',
            quote: 'Recommend Q4_K_M.',
            source_url: `https://huggingface.co/${repo}/blob/${pin}/README.md`,
          },
        ],
        profiles: [{ label: 'Deployment-only example', hints: [] }],
      },
    }),
  );
  await page.goto(`/#/models/repo/${repo}?revision=${pin}`);
  const suggest = page.getByRole('button', { name: 'Suggest', exact: true });
  await expect(suggest).toBeDisabled();
  openCard();
  await suggest.click();
  const q4 = page.getByRole('checkbox', {
    name: 'Select model-Q4_K_M and all required files',
  });
  const media = page.getByRole('checkbox', {
    name: 'Select ' + projector,
    exact: true,
  });
  const optional = page.getByRole('checkbox', {
    name: 'Select ' + draft,
    exact: true,
  });
  const q5 = page.getByRole('checkbox', {
    name: 'Select ' + alternative,
    exact: true,
  });
  const bundle = page.getByRole('region', {
    name: 'Suggested download bundle',
  });
  await expect(bundle).toContainText('all 2 required files');
  await expect(bundle).toContainText('Projector: ' + projector);
  await expect(page.getByText('Deployment-only example')).toHaveCount(0);
  await expect(q4).toBeChecked();
  await expect(media).toBeChecked();
  await expect(optional).not.toBeChecked();
  await q4.uncheck();
  await media.uncheck();
  await q5.check();
  await suggest.click();
  await expect(q5).toBeChecked();
  await expect(q4).not.toBeChecked();
  await expect(media).not.toBeChecked();
  await expect(
    fixture.writes.filter((w) => w.path === '/api/downloads/files'),
  ).toHaveLength(0);
  await page
    .getByRole('button', { name: 'Replace selection with this bundle' })
    .click();
  await expect(q4).toBeChecked();
  await expect(media).toBeChecked();
  await expect(q5).not.toBeChecked();
  await expect(optional).not.toBeChecked();
  // Only the ordinary download button starts a download, not Suggest or replace.
  const submitted = page.waitForRequest('**/api/downloads/files');
  await page.getByRole('button', { name: 'Download selected' }).click();
  expect((await submitted).postDataJSON()).toMatchObject({
    repo,
    revision: pin,
    selected: ['split-q4', projector],
  });
});
