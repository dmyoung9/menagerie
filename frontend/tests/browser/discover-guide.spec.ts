import { pickOption } from './pick-option';
import { test, expect } from './fixtures';

const revision = 'd'.repeat(40);
const gib = 1024 ** 3;

test('keeps trending and checks two starter files only after a task is chosen', async ({
  page,
  fixture,
}) => {
  const queries: URLSearchParams[] = [];
  await page.route('**/api/catalog/hf/files?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    queries.push(params);
    return route.fulfill({
      json: {
        revision,
        files: [
          { name: 'example-Q4_K_M.gguf', size: 2 * gib },
          { name: 'example-F16.gguf', size: 12 * gib },
        ],
      },
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const [catalogRequest] = await Promise.all([
    page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname === '/api/catalog/hf';
    }),
    page.goto('/#/models/discover'),
  ]);
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await expect(guide).toBeVisible();
  const params = new URL(catalogRequest.url()).searchParams;
  expect(params.get('sort')).toBe('trending_score');
  expect(params.get('q')).toBe('');
  await expect(
    page.getByText('Showing 1 out of 1 model', { exact: true }),
  ).toBeVisible();
  expect(queries).toHaveLength(0);
  await guide.getByRole('button', { name: 'Help with code' }).click();
  await expect(guide.getByText(/Files within GPU budget/)).toHaveCount(2);
  await expect(
    guide.getByText(/Context and engine support aren’t checked/),
  ).toBeVisible();
  expect(queries).toHaveLength(2);
  await expect(
    guide.getByText('Try this for explaining code or writing small snippets.'),
  ).toBeVisible();
  expect(
    await guide.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);

  await guide
    .getByRole('button', { name: 'Review files for Qwen2.5 Coder 3B' })
    .click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('radio', { name: /example-Q4_K_M.gguf/ }),
  ).toBeChecked();
  await expect(
    dialog.getByRole('radio', { name: /example-F16.gguf/ }),
  ).not.toBeChecked();
  expect(queries[2].get('revision')).toBe(revision);
  expect(fixture.writes).toEqual([]);
});

test('does not give a vision fit label without a known associated projector', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf/files?*', (route) => {
    const repo = new URL(route.request().url()).searchParams.get('repo');
    const weight = 'example-Q4_K_M.gguf';
    const projector = 'mmproj.gguf';
    return route.fulfill({
      json: {
        revision,
        files: [
          { name: weight, size: 2 * gib },
          { name: projector, size: gib },
        ],
        capabilities: {
          input: ['image', 'text'],
          evidence: [],
          dependencies: repo?.startsWith('LiquidAI')
            ? [
                {
                  name: projector,
                  size: gib,
                  kind: 'projector',
                  suggested: true,
                  matched_weights: [weight],
                },
              ]
            : [],
        },
      },
    });
  });
  await page.goto('/#/models/discover');
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Work with images' }).click();
  await expect(guide.getByText(/Files within GPU budget/)).toHaveCount(1);
  await expect(guide.getByText('Not enough file information')).toBeVisible();
  await expect(guide.getByRole('listitem').first()).toContainText('LFM3 VL 2B');
  await guide
    .getByRole('button', { name: 'Review files for LFM3 VL 2B' })
    .click();
  await expect(
    page.getByRole('dialog').getByText('2 files included', { exact: true }),
  ).toBeVisible();
});

test('offers manual review on missing GPU telemetry or supplier failure', async ({
  page,
  fixture,
}) => {
  fixture.host.gpus = [];
  await page.route('**/api/catalog/hf/files?*', (route) => {
    const repo = new URL(route.request().url()).searchParams.get('repo');
    if (repo?.startsWith('bartowski'))
      return route.fulfill({ status: 503, json: { detail: 'offline' } });
    return route.fulfill({
      json: { revision, files: [{ name: 'example-Q4_K_M.gguf', size: gib }] },
    });
  });
  await page.goto('/#/models/discover');
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Write and summarize' }).click();
  await expect(guide.getByText('GPU budget unavailable')).toBeVisible();
  await expect(guide.getByText('Couldn’t check files')).toBeVisible();
  await expect(guide.getByText('Files within GPU budget')).toHaveCount(0);
  await expect(
    guide.getByRole('button', { name: 'Review files for Qwen2.5 0.5B' }),
  ).toBeEnabled();
});

test('distinguishes over-budget weights from incomplete manifests', async ({
  page,
  fixture,
}) => {
  // Even an offload-capable runtime cannot fit 15 GiB here.
  fixture.host.ram_available_mib = 4096;
  await page.route('**/api/catalog/hf/files?*', (route) => {
    const repo = new URL(route.request().url()).searchParams.get('repo');
    return route.fulfill({
      json: {
        revision,
        files: [
          repo?.startsWith('bartowski')
            ? { name: 'example-F16.gguf', size: 15 * gib }
            : { name: 'example-Q4_K_M-00001-of-00002.gguf', size: gib },
          ...(repo?.startsWith('bartowski')
            ? []
            : [{ name: 'example-F16.gguf', size: 15 * gib }]),
        ],
      },
    });
  });
  await page.goto('/#/models/discover');
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Write and summarize' }).click();
  await expect(guide.getByText('Files exceed GPU budget')).toBeVisible();
  await expect(guide.getByText('Not enough file information')).toBeVisible();
  await expect(guide.getByText('Files within GPU budget')).toHaveCount(0);
});

test('keeps incomplete manifests distinct when a known weight could offload', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf/files?*', (route) => {
    const repo = new URL(route.request().url()).searchParams.get('repo');
    return route.fulfill({
      json: {
        revision,
        files: [
          repo?.startsWith('bartowski')
            ? { name: 'example-F16.gguf', size: 15 * gib }
            : { name: 'example-Q4_K_M-00001-of-00002.gguf', size: gib },
          ...(repo?.startsWith('bartowski')
            ? []
            : [{ name: 'example-F16.gguf', size: 15 * gib }]),
        ],
      },
    });
  });
  // Enter through Engines so the offload-capable engine is already in the registry.
  await page.goto('/#/engines');
  await expect(page.getByText('Example engine', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Models', exact: true }).click();
  await page.getByRole('button', { name: 'Discover', exact: true }).click();
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Write and summarize' }).click();
  await expect(
    guide.getByRole('listitem').filter({ hasText: 'Qwen2.5 3B' }),
  ).toContainText('Files may fit with CPU offload');
  await expect(
    guide.getByRole('listitem').filter({ hasText: 'Qwen2.5 0.5B' }),
  ).toContainText('Not enough file information');
  await expect(guide.getByText('Files within GPU budget')).toHaveCount(0);
});

test('an older task cannot reappear after the user switches tasks', async ({
  page,
}) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const oldRequests = { started: 0, finished: 0 };
  await page.route('**/api/catalog/hf/files?*', async (route) => {
    const repo = new URL(route.request().url()).searchParams.get('repo');
    const older = repo?.includes('Coder');
    if (older) {
      oldRequests.started += 1;
      await gate;
    }
    try {
      await route.fulfill({
        json: { revision, files: [{ name: 'example-Q4_K_M.gguf', size: gib }] },
      });
    } catch (error) {
      if (!older) throw error;
      // The browser may already have canceled these superseded requests.
    } finally {
      if (older) oldRequests.finished += 1;
    }
  });
  await page.goto('/#/models/discover');
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Help with code' }).click();
  try {
    await expect.poll(() => oldRequests.started).toBe(2);
    await guide.getByRole('button', { name: 'Write and summarize' }).click();
    await expect(
      guide.getByText('Start here for drafting and summarizing text.'),
    ).toBeVisible();
  } finally {
    release();
  }
  await expect.poll(() => oldRequests.finished).toBe(2);
  await expect(
    guide.getByText('Qwen2.5 Coder 3B', { exact: true }),
  ).toHaveCount(0);
  await expect(guide.getByText('Qwen2.5 3B', { exact: true })).toBeVisible();
});

test('intended context uses matching repeated runs and falls back to file sizing', async ({
  page,
}) => {
  const sha256 = 'f'.repeat(64);
  const contexts: Array<string | null> = [];
  await page.route('**/api/catalog/hf/files?*', (route) =>
    route.fulfill({
      json: {
        revision,
        files: [{ name: 'example-Q4_K_M.gguf', size: 2 * gib, sha256 }],
      },
    }),
  );
  await page.route('**/api/catalog/observed-fit?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('sha256')).toBe(sha256);
    expect(params.get('revision')).toBe(revision);
    const context = params.get('context');
    contexts.push(context);
    return route.fulfill({
      json:
        context === '8192' && params.get('repo')?.startsWith('bartowski/')
          ? {
              context_tokens: 8192,
              sample_count: 2,
              gpu_mib: 3584,
              deployment: 'Existing chat',
              engine: 'llama.cpp',
            }
          : null,
    });
  });
  await page.goto('/#/models/discover');
  const guide = page.getByRole('region', { name: 'What can I run?' });
  await guide.getByRole('button', { name: 'Write and summarize' }).click();
  await expect(guide.getByText('Observed GPU use within budget')).toBeVisible();
  await expect(
    guide.getByText(/GPU buffers across 2 runs.*Existing chat/),
  ).toBeVisible();
  await expect(guide.getByText('Files within GPU budget')).toHaveCount(1);
  await pickOption(guide.getByLabel('Intended context'), '32768');
  await expect(guide.getByText('Observed GPU use within budget')).toHaveCount(
    0,
  );
  await expect(guide.getByText('Files within GPU budget')).toHaveCount(2);
  expect(contexts).toEqual(['8192', '8192', '32768', '32768']);
});
