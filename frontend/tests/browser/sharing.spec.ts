import { test, expect } from './fixtures';
import { decodeShare } from '../../src/share-links';

const repo = 'example-labs/Sparrow-GGUF';
const sha = 'b'.repeat(64);
const revision = 'a'.repeat(40);

test('model detail offers a Hub link and a recipient-instance link', async ({
  page,
  fixture,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  Object.assign(fixture.registry.models[0], {
    repo,
    source_revision: revision,
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Copy Hugging Face link' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'https://huggingface.co/' + repo,
  );
  await page.getByRole('button', { name: 'Copy Menagerie link' }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(
    'menagerie://open/models/repo/' +
      repo +
      '?revision=' +
      revision +
      '&view=about',
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto('/#/deployments');
  await page.getByRole('button', { name: 'Open shared link' }).click();
  await page.getByRole('textbox', { name: 'Shared Menagerie link' }).fill(link);
  await page.getByRole('button', { name: 'Open here' }).click();
  await expect(page).toHaveURL(new RegExp('/#/models/repo/' + repo));
});

test('sharing writes nothing; save creates a disabled copy with recipient IDs', async ({
  page,
  fixture,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  Object.assign(fixture.registry.models[0], {
    repo,
    source_revision: revision,
    sha256: sha,
  });
  Object.assign(fixture.registry.runtimes[0].capabilities!, {
    sha256: 'c'.repeat(64),
    formats: ['gguf'],
  });
  fixture.registry.runtimes[0].trust = true;
  const source = fixture.registry.deployments.find((d) => d.id === 'idle')!;
  source.config = { 'ctx-size': 16384 };
  source.profile_snapshot = {
    artifact_id: 'model',
    runtime_id: 'engine',
    config: source.config,
    raw_args: ['--secret'],
    catalog: {},
  };
  await page.goto('/#/deployments/idle');
  await page.getByRole('button', { name: 'Copy deployment link' }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toMatch(/^menagerie:\/\/open\/share\?deployment=/);
  const parsed = decodeShare(link.split('deployment=')[1]);
  expect(parsed?.config).toEqual({ 'ctx-size': 16384 });
  expect(parsed?.sender).toBeUndefined();
  expect(parsed?.omitted).toBe(true);
  fixture.registry.models[0].id = 'recipient-weights';
  fixture.registry.runtimes[0].id = 'recipient-engine';
  const modelFile = {
    name: 'example.gguf',
    sha256: sha,
    size: 1024,
    status: 'downloaded',
    local_path: fixture.registry.models[0].local_path,
  };
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({
      json: {
        repo,
        revision,
        files: [modelFile],
        groups: [
          {
            id: 'q4',
            name: 'q4',
            kind: 'standalone',
            required: [modelFile.name],
            complete: true,
            local_status: { [modelFile.name]: 'downloaded' },
            downloaded_count: 1,
            failed_count: 0,
            downloading_count: 0,
          },
        ],
      },
    }),
  );
  await page.route('**/api/models', (route) =>
    route.fulfill({ json: fixture.registry.models }),
  );
  await page.route('**/api/registry/downloaded_files', (route) =>
    route.fulfill({
      json: [{ ...modelFile, repo, source_revision: revision }],
    }),
  );
  await page.goto('/#/deployments');
  await page.reload();
  await page.getByRole('button', { name: 'Open shared link' }).click();
  await page.getByRole('textbox', { name: 'Shared Menagerie link' }).fill(link);
  await page.getByRole('button', { name: 'Open here' }).click();
  await expect(page.getByText('Exact model files found')).toBeVisible();
  await expect(page.getByText('Matching engine installed')).toBeVisible();
  expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
    false,
  );
  await page
    .getByRole('textbox', { name: 'Deployment name' })
    .fill('Imported Sparrow');
  await page.getByRole('button', { name: 'Import deployment' }).click();
  await expect(
    page.getByRole('heading', { name: 'Imported Sparrow', exact: true }),
  ).toBeVisible();
  const body = fixture.writes.find((w) => w.path === '/api/model-setups')?.body;
  expect(body).toMatchObject({
    artifact_id: 'recipient-weights',
    runtime_id: 'recipient-engine',
    enabled: false,
    raw_args: [],
    config: { 'ctx-size': 16384 },
  });
});
