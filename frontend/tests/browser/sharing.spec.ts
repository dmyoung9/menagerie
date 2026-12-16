import { test, expect } from './fixtures';
import { decodeShare, encodeShare } from '../../src/share-links';

const repo = 'example-labs/Sparrow-GGUF';
const sha = 'b'.repeat(64);
const revision = 'a'.repeat(40);

test('model detail links to the repository and copies a recipient-instance link', async ({
  page,
  fixture,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  Object.assign(fixture.registry.models[0], {
    repo,
    source: 'huggingface',
    source_revision: revision,
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: undefined });
  });
  await page.goto('/#/models/installed/model');
  const header = page.locator('.installed-hero');
  await expect(
    header.getByRole('button', { name: 'Explore repository' }),
  ).toBeVisible();
  await header.getByRole('button', { name: 'Copy', exact: true }).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(link).toBe(
    `https://dmyoung9.github.io/menagerie/#m/${repo}/${revision}`,
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.goto('/#/deployments');
  await expect(
    page.getByRole('link', { name: 'Compare models' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Open shared link' }).click();
  await page.getByLabel('Menagerie link').fill('https://example.org/#m/a/b');
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(
    page.getByText('Paste a complete Menagerie model or deployment link.'),
  ).toBeVisible();
  await page.getByLabel('Menagerie link').fill(link);
  await page.getByRole('button', { name: 'Review' }).click();
  await expect(page).toHaveURL(new RegExp('/#/models/repo/' + repo));
});

for (const recipientVersion of ['b122', 'b124']) {
  test(`sharing review warns only for the older recipient build ${recipientVersion}`, async ({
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
    fixture.registry.runtimes[0].version = 'b123';
    fixture.registry.runtimes[0].managed = {
      source: 'llama.cpp',
      backend: 'cpu',
      recipe_id: 'd'.repeat(64),
    };
    const source = fixture.registry.deployments.find((d) => d.id === 'idle')!;
    const legacy = recipientVersion === 'b124';
    const projector = legacy ? 'mmproj-BF16.gguf' : 'vision/mmproj.gguf';
    source.config = { 'ctx-size': 16384, mmproj: '/installed/vision.gguf' };
    source.profile_snapshot = {
      artifact_id: 'model',
      runtime_id: 'engine',
      config: source.config,
      raw_args: ['--secret'],
      catalog: { model: { limit: { output: 3072 } } },
    };
    await page.route('**/api/registry/downloaded_files', (route) =>
      route.fulfill({
        json: [
          {
            name: projector,
            repo,
            source_revision: revision,
            local_path: '/installed/vision.gguf',
            status: 'downloaded',
            role: legacy ? null : 'projector',
            sha256: 'f'.repeat(64),
          },
        ],
      }),
    );
    await page.goto('/#/deployments/idle');
    await page.getByRole('button', { name: 'Copy deployment link' }).click();
    const link = await page.evaluate(() => navigator.clipboard.readText());
    expect(link).toMatch(/^https:\/\/dmyoung9\.github\.io\/menagerie\/#d\//);
    const parsed = decodeShare(link.split('#d/')[1]);
    expect(parsed?.config).toEqual({ 'ctx-size': 16384 });
    expect(parsed?.max_output_tokens).toBe(3072);
    expect(parsed?.model.projector_path).toBe(projector);
    expect(parsed?.sender).toBeUndefined();
    expect(parsed?.omitted).toBe(true);
    fixture.registry.models[0].id = 'recipient-weights';
    fixture.registry.runtimes[0].id = 'recipient-engine';
    fixture.registry.runtimes[0].version = recipientVersion;
    fixture.registry.runtimes[0].capabilities!.sha256 = 'e'.repeat(64);
    const imported = {
      id: 'queued-import',
      name: 'Import deployment: Imported Sparrow',
      created_at: Date.now() / 1000,
      revision: 1,
      state: 'QUEUED',
      operation: 'shared_deployment_import',
      deployment_id: 'imported-sparrow',
    };
    const submissions: unknown[] = [];
    let fileChecks = 0;
    await page.route('**/api/shared-deployments/files', (route) => {
      if (++fileChecks === 1)
        return route.fulfill({
          status: 409,
          json: { detail: 'No manifest yet' },
        });
      return route.fulfill({
        json: [
          {
            name: 'sparrow-Q4_K_M-00001-of-00002.gguf',
            role: 'weights',
            size: 400 * 1048576,
            installed: true,
            available_locally: false,
          },
          {
            name: 'sparrow-Q4_K_M-00002-of-00002.gguf',
            role: 'weights',
            size: 300 * 1048576,
            installed: false,
            available_locally: true,
          },
          {
            name: projector,
            role: 'projector',
            size: 90 * 1048576,
            installed: false,
            available_locally: false,
          },
        ],
      });
    });
    await page.route('**/api/shared-deployments/import', async (route) => {
      submissions.push(route.request().postDataJSON());
      fixture.registry.jobs = [imported];
      await route.fulfill({ status: 202, json: imported });
    });
    await page.goto('/#/deployments');
    await page.reload();
    await expect(
      page.getByRole('link', { name: 'Compare models' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Open shared link' }).click();
    await page
      .getByLabel('Menagerie link')
      .fill(
        legacy
          ? 'menagerie://open/share?deployment=' + link.split('#d/')[1]
          : link,
      );
    await page.getByRole('button', { name: 'Review' }).click();
    await expect(
      page.getByRole('button', { name: 'Import deployment' }),
    ).toBeDisabled();
    await page.getByRole('button', { name: 'Retry file check' }).click();
    const files = page.getByRole('table', { name: 'Required model files' });
    await expect(
      files.getByText('sparrow-Q4_K_M-00001-of-00002.gguf'),
    ).toBeVisible();
    await expect(
      files.getByText('sparrow-Q4_K_M-00002-of-00002.gguf'),
    ).toBeVisible();
    await expect(
      files.getByText('May reuse a matching local file'),
    ).toBeVisible();
    await expect(files.getByText(projector)).toBeVisible();
    await expect(files.getByText('Weights', { exact: true })).toHaveCount(2);
    await expect(files.getByText('Projector', { exact: true })).toBeVisible();
    await expect(files.getByText('400.0 MiB')).toBeVisible();
    await expect(
      files.getByText('Will download if still missing'),
    ).toBeVisible();
    await expect(
      files.getByText('Found locally; verified during import'),
    ).toBeVisible();
    await expect(files.getByText(/Q4_K_M · .*fit/i)).toHaveCount(2);
    await expect(files.getByRole('checkbox')).toHaveCount(0);
    await expect(files.getByRole('button')).toHaveCount(0);
    await expect(
      page.getByText('Context capacity', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Max output tokens', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText('3,072', { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 360, height: 800 });
    await expect(
      files.getByText('Will download if still missing'),
    ).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth))
      .toBe(360);
    const weightRow = files
      .getByRole('row')
      .filter({ hasText: '00001-of-00002' });
    const layout = await weightRow.evaluate((row) => {
      const y = (cell: string) =>
        row
          .querySelector(`[data-table-stack="${cell}"]`)!
          .getBoundingClientRect().top;
      return { name: y('primary'), size: y('meta-end'), type: y('meta-start') };
    });
    expect(Math.abs(layout.name - layout.size)).toBeLessThan(3);
    expect(layout.type).toBeGreaterThan(layout.name);
    if (recipientVersion === 'b122') {
      await expect(page.getByText(/Your engine build is older/)).toBeVisible();
    } else {
      await expect(page.getByText('Newer engine installed')).toBeVisible();
      await expect(page.getByText(/Your engine build is older/)).toHaveCount(0);
    }
    expect(submissions).toEqual([]);
    await page
      .getByRole('textbox', { name: 'Deployment name' })
      .fill('Imported Sparrow');
    await page.getByRole('button', { name: 'Import deployment' }).click();
    await expect(page).toHaveURL(/#\/events(?:\?|$)/);
    await expect(
      page.getByRole('heading', { name: imported.name, exact: true }),
    ).toBeVisible();
    expect(submissions).toEqual([{ name: 'Imported Sparrow', share: parsed }]);
    expect(fixture.writes.some((w) => w.path === '/api/model-setups')).toBe(
      false,
    );
  });
}

test('an oversized shared deployment can open the Discover guide without importing anything', async ({
  page,
  fixture,
}) => {
  const payload = encodeShare({
    v: 2,
    kind: 'deployment',
    name: 'Oversized fixture',
    model: { repo, revision, sha256: sha, bytes: 64 * 1024 ** 3 },
    runtime: { engine: 'llama.cpp', source: 'llama.cpp' },
    config: { 'ctx-size': 32768 },
    policy: {
      idle_timeout: 300,
      queue_timeout: 10,
      priority: 50,
      allow_eviction: false,
    },
    omitted: false,
  });
  await page.route('**/api/shared-deployments/files', (route) =>
    route.fulfill({ status: 409, json: { detail: 'Fixture has no manifest' } }),
  );
  await page.goto('/#/share?deployment=' + payload);
  await expect(page.getByText('Weights exceed one GPU')).toBeVisible();
  await page
    .getByRole('link', { name: 'Find a different model for this computer' })
    .click();
  await expect(
    page.getByRole('region', { name: 'What can I run?' }),
  ).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole('heading', { name: 'Oversized fixture' }),
  ).toBeVisible();
  expect(
    fixture.writes.some((w) => w.path === '/api/shared-deployments/import'),
  ).toBe(false);
});

test('invalid handler landing page offers no in-app paste fallback', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/share?deployment=invalid');
  await expect(
    page.getByRole('heading', { name: 'Invalid deployment link' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Open shared link' }),
  ).toHaveCount(0);
  expect(
    fixture.writes.some((w) => w.path === '/api/shared-deployments/import'),
  ).toBe(false);
});

for (const repository of ['example-labs/custom-llama', undefined]) {
  test(`manual engine setup stays local with repository ${repository}`, async ({
    page,
    fixture,
  }) => {
    const payload = encodeShare({
      v: 3,
      kind: 'deployment',
      name: 'Custom engine fixture',
      model: { repo, revision, sha256: sha, bytes: 2048 },
      runtime: {
        engine: 'llama.cpp',
        version: 'v1.2.3',
        sha256: 'd'.repeat(64),
        repository,
      },
      config: {},
      policy: {
        idle_timeout: 300,
        queue_timeout: 10,
        priority: 50,
        allow_eviction: false,
      },
      omitted: false,
    });
    const externalRequests: string[] = [];
    await page.route('**/*github.com/**', (route) => {
      externalRequests.push(route.request().url());
      return route.abort();
    });
    await page.route('**/api/shared-deployments/files', (route) =>
      route.fulfill({
        json: [
          {
            name: 'sparrow.gguf',
            role: 'weights',
            size: 2048,
            installed: true,
            available_locally: false,
          },
        ],
      }),
    );
    await page.goto('/#/share?deployment=' + payload);
    await expect(page.getByText('Set up this engine manually')).toBeVisible();
    await expect(page.getByText('llama.cpp · v1.2.3').first()).toBeVisible();
    await expect(page.getByText('Register existing engine')).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Engines → Discover' }),
    ).toHaveAttribute('href', '#/engines/discover');
    await expect(
      page.getByRole('table', { name: 'Required model files' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Import deployment' }),
    ).toBeDisabled();
    if (repository) {
      await expect(
        page.getByRole('link', { name: repository }),
      ).toHaveAttribute('href', 'https://github.com/example-labs/custom-llama');
    } else {
      await expect(
        page.getByText(/doesn’t name an engine repository/),
      ).toBeVisible();
      await expect(page.locator('a[href^="https://github.com/"]')).toHaveCount(
        0,
      );
    }
    const existing = fixture.registry.runtimes[0];
    Object.assign(existing, {
      version: 'v1.2.3',
      managed: undefined,
      fork_url: repository && 'https://github.com/' + repository,
      trust: false,
    });
    Object.assign(existing.capabilities!, {
      sha256: 'd'.repeat(64),
      formats: ['gguf'],
    });
    await page.reload();
    const submit = page.getByRole('button', { name: 'Import deployment' });
    await expect(submit).toBeDisabled();
    existing.trust = true;
    await page.reload();
    await expect(submit).toBeEnabled();
    await expect(page.getByText('Set up this engine manually')).toHaveCount(0);
    expect(externalRequests).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });
}
