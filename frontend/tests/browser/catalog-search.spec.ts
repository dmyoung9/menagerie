import { pickOption } from './pick-option';
import { test, expect } from './fixtures';

test('searches by Hub trending, applies a server-side format filter, and extends results in order', async ({
  page,
}) => {
  const requests: URLSearchParams[] = [];
  await page.route('**/api/catalog/hf?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.get('q')) {
      await route.fulfill({ json: [{ id: 'fixture/trending' }] });
      return;
    }
    requests.push(params);
    if (params.get('format') === 'gguf') {
      await route.fulfill({
        json: [{ id: 'fixture/model-gguf', tags: ['gguf'] }],
      });
      return;
    }
    const offset = Number(params.get('offset'));
    await route.fulfill({
      json: Array.from({ length: offset ? 2 : 25 }, (_, index) => ({
        id: `fixture/model-${index + offset}`,
      })),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/models/discover');
  await page
    .getByRole('textbox', { name: 'Catalog search' })
    .fill('new family');
  await page.getByRole('button', { name: 'Search catalog' }).click();
  await expect(page.getByText(/Showing 24 results/)).toBeVisible();
  expect(Object.fromEntries(requests[0])).toEqual({
    q: 'new family',
    sort: 'trending_score',
    offset: '0',
    limit: '25',
  });
  await expect(
    page.getByLabel('Open fixture/model-24 supplier page'),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Load more models' }).click();
  await expect(page.getByText(/Showing 26 results/)).toBeVisible();
  expect(requests[1].get('offset')).toBe('24');
  await expect(
    page.getByLabel('Open fixture/model-25 supplier page'),
  ).toBeVisible();
  await pickOption(
    page.getByRole('button', { name: 'Format', exact: true }),
    'gguf',
  );
  await expect(
    page.getByLabel('Open fixture/model-gguf supplier page'),
  ).toBeVisible();
  await expect(
    page.getByLabel('Open fixture/model-25 supplier page'),
  ).toHaveCount(0);
  expect(requests[2].get('format')).toBe('gguf');
  expect(requests[2].get('offset')).toBe('0');
  await pickOption(
    page.getByRole('button', { name: 'Sort by', exact: true }),
    'downloads',
  );
  await expect.poll(() => requests[3]?.get('sort')).toBe('downloads');
  expect(
    await page
      .getByRole('region', { name: 'Model catalog' })
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
});

test('a supplier failure is not presented as zero results', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf?*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (query === 'offline')
      await route.fulfill({
        status: 503,
        json: { detail: 'Hugging Face unavailable' },
      });
    else await route.fulfill({ json: [{ id: 'fixture/working-model' }] });
  });
  await page.goto('/#/models/discover');
  const input = page.getByRole('textbox', { name: 'Catalog search' });
  await input.fill('working');
  await input.press('Enter');
  await expect(
    page.getByLabel('Open fixture/working-model supplier page'),
  ).toBeVisible();
  await input.fill('offline');
  await input.press('Enter');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Hugging Face unavailable' }),
  ).toContainText('Showing the last successful results.');
  await expect(
    page.getByLabel('Open fixture/working-model supplier page'),
  ).toBeVisible();
  await expect(page.getByText(/No matching models/)).toHaveCount(0);
});

test('shows Hugging Face trending with an empty input, and typing a query can replace it', async ({
  page,
}) => {
  let trendingRequests = 0;
  await page.route('**/api/catalog/hf?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('sort')).toBe('trending_score');
    if (params.get('q') === '') {
      trendingRequests++;
      await route.fulfill({ json: [{ id: 'fixture/trending' }] });
    } else {
      await route.fulfill({ json: [{ id: 'fixture/exact-model' }] });
    }
  });
  await page.goto('/#/models/discover');
  const input = page.getByRole('textbox', { name: 'Catalog search' });
  await expect(input).toHaveValue('');
  await expect(
    page.getByLabel('Open fixture/trending supplier page'),
  ).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: 'Trending on Hugging Face' }),
  ).toBeVisible();
  expect(trendingRequests).toBe(1);
  await input.fill('exact');
  await input.press('Enter');
  await expect(
    page.getByLabel('Open fixture/exact-model supplier page'),
  ).toBeVisible();
  await expect(
    page.getByLabel('Open fixture/trending supplier page'),
  ).toHaveCount(0);
});

test('a slow default browse response cannot replace a submitted query', async ({
  page,
}) => {
  let started!: () => void;
  let release!: () => void;
  const browseStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const browseGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/catalog/hf?*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (query === '') {
      started();
      await browseGate;
      await route
        .fulfill({ json: [{ id: 'fixture/late-trending' }] })
        .catch(() => {});
    } else {
      await route.fulfill({ json: [{ id: 'fixture/requested' }] });
    }
  });
  await page.goto('/#/models/discover');
  await browseStarted;
  await expect(page.getByText('Loading trending models…')).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Catalog search' });
  await input.fill('requested');
  await input.press('Enter');
  await expect(
    page.getByLabel('Open fixture/requested supplier page'),
  ).toBeVisible();
  release();
  await expect(
    page.getByLabel('Open fixture/late-trending supplier page'),
  ).toHaveCount(0);
});

test('a pasted repository URL bypasses a leftover browse format filter', async ({
  page,
}) => {
  const calls: URLSearchParams[] = [];
  await page.route('**/api/catalog/hf?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    calls.push(params);
    if (params.get('q')?.startsWith('https://')) {
      await route.fulfill({
        json: params.has('format') ? [] : [{ id: 'fixture/model-gguf' }],
      });
      return;
    }
    await route.fulfill({ json: [{ id: 'fixture/browse-result' }] });
  });
  await page.goto('/#/models/discover');
  const format = page.getByRole('button', { name: 'Format', exact: true });
  await pickOption(format, 'safetensors');
  await expect.poll(() => calls.at(-1)?.get('format')).toBe('safetensors');
  const search = page.getByRole('textbox', { name: 'Catalog search' });
  await search.fill('https://huggingface.co/fixture/model-gguf/tree/main');
  await search.press('Enter');
  await expect(
    page.getByLabel('Open fixture/model-gguf supplier page'),
  ).toBeVisible();
  expect(calls.at(-1)?.has('format')).toBe(false);
  await expect(format).toHaveAttribute('data-value', 'safetensors');
  await search.fill('another model');
  await search.press('Enter');
  await expect.poll(() => calls.at(-1)?.get('q')).toBe('another model');
  expect(calls.at(-1)?.get('format')).toBe('safetensors');
});

test('a pasted pinned Hub link keeps its revision in both model entry points', async ({
  page,
}) => {
  // Reproducer: a pinned public Prism model link. Keep browser tests
  // offline with an equivalent synthetic catalog, manifest and file response.
  const repo = 'fixture/pinned-model';
  const pinned = '839bd57023c1558945afea70a74fa83c054f35f9';
  const catalogLink = `https://huggingface.co/${repo}/blob/${pinned}/model.gguf`;
  const variantRevisions: (string | null)[] = [];
  const manifestRevisions: (string | null)[] = [];
  await page.route('**/api/catalog/hf?*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    await route.fulfill({ json: query === catalogLink ? [{ id: repo }] : [] });
  });
  await page.route('**/api/catalog/hf/files?*', async (route) => {
    variantRevisions.push(
      new URL(route.request().url()).searchParams.get('revision'),
    );
    await route.fulfill({
      json: {
        repo,
        revision: pinned,
        files: [{ name: 'model.gguf', size: 100 }],
      },
    });
  });
  await page.route('**/api/downloads/manifest', async (route) => {
    manifestRevisions.push(route.request().postDataJSON()?.revision ?? null);
    await route.fulfill({
      json: { repo, revision: pinned, groups: [], files: [] },
    });
  });
  await page.goto('/#/models/discover');
  const search = page.getByRole('textbox', { name: 'Catalog search' });
  await search.fill(catalogLink);
  await search.press('Enter');
  await page.getByRole('button', { name: 'Choose variant' }).click();
  await expect.poll(() => variantRevisions[0]).toBe(pinned);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Explore model' }).click();
  await expect(page).toHaveURL(new RegExp(`revision=${pinned}`));
  await expect.poll(() => manifestRevisions[0]).toBe(pinned);
});

test('an exact Hub repository ID is not screened out by the browse format', async ({
  page,
}) => {
  const repo = 'unsloth/Qwen3-VL-4B-Instruct-GGUF';
  await page.route('**/api/catalog/hf?*', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    await route.fulfill({
      json:
        params.get('q') === repo && !params.has('format')
          ? [{ id: repo, tags: ['gguf'] }]
          : [],
    });
  });
  await page.goto('/#/models/discover');
  await pickOption(
    page.getByRole('button', { name: 'Format', exact: true }),
    'safetensors',
  );
  const input = page.getByRole('textbox', { name: 'Catalog search' });
  await input.fill(repo);
  await input.press('Enter');
  await expect(
    page.getByLabel('Open ' + repo + ' supplier page'),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: /Open on Hugging Face/ }),
  ).toHaveAttribute('href', 'https://huggingface.co/' + repo);
});

for (const [width, direction] of [
  [390, 'down'],
  [1280, 'right'],
] as const) {
  test(`Discover uses a ${direction} picker and preserves the filter when dismissed`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#/models/discover');
    const trigger = page.getByRole('button', { name: 'Format', exact: true });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: 'Format' });
    await expect(picker).toHaveAttribute('data-swipe-direction', direction);
    await expect(
      picker.getByRole('button', { name: 'All formats' }),
    ).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(picker.getByRole('button', { name: 'GGUF' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(picker).not.toBeVisible();
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute('data-value', '');
    await pickOption(trigger, 'gguf');
    await expect(trigger).toHaveAttribute('data-value', 'gguf');
    await expect(page.locator('select:visible')).toHaveCount(0);
  });
}
