import { test, expect } from './fixtures';
import { devices } from '@playwright/test';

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
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(
    page.getByText('Showing 24 models', { exact: true }),
  ).toBeVisible();
  expect(Object.fromEntries(requests[0])).toEqual({
    q: 'new family',
    sort: 'trending_score',
    offset: '0',
    limit: '25',
  });
  await expect(page.getByLabel('Open fixture/model-24')).toHaveCount(0);
  await page
    .locator('[data-infinite-footer="more models"]')
    .scrollIntoViewIfNeeded();
  await expect(
    page.getByText('Showing 26 out of 26 models', { exact: true }),
  ).toBeVisible();
  expect(requests[1].get('offset')).toBe('24');
  await expect(page.getByLabel('Open fixture/model-25')).toBeVisible();
  await page.getByRole('radio', { name: 'GGUF', exact: true }).check();
  await expect(page.getByLabel('Open fixture/model-gguf')).toBeVisible();
  await expect(page.getByLabel('Open fixture/model-25')).toHaveCount(0);
  expect(requests[2].get('format')).toBe('gguf');
  expect(requests[2].get('offset')).toBe('0');
  await expect(
    page.getByText('Showing 1 out of 1 model', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('radio', { name: 'Most downloaded', exact: true })
    .check();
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
  await expect(page.getByLabel('Open fixture/working-model')).toBeVisible();
  await input.fill('offline');
  await input.press('Enter');
  await expect(
    page.getByRole('alert').filter({ hasText: 'Hugging Face unavailable' }),
  ).toContainText('Showing the last successful results.');
  await expect(page.getByLabel('Open fixture/working-model')).toBeVisible();
  await expect(
    page.getByText('Showing 0 out of 0 models', { exact: true }),
  ).toHaveCount(0);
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
  await expect(page.getByLabel('Open fixture/trending')).toBeVisible();
  await expect(
    page.getByRole('status').filter({ hasText: /^Showing 1 out of 1 model$/ }),
  ).toBeVisible();
  expect(trendingRequests).toBe(1);
  await input.fill('exact');
  await input.press('Enter');
  await expect(page.getByLabel('Open fixture/exact-model')).toBeVisible();
  await expect(page.getByLabel('Open fixture/trending')).toHaveCount(0);
});

test('keeps the Search label while the request is pending', async ({
  page,
}) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/catalog/hf?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q')) await pending;
    await route.fulfill({ json: [{ id: 'fixture/result' }] });
  });
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  const search = page.getByRole('button', { name: 'Search', exact: true });
  await search.click();
  await expect(search).toBeDisabled();
  await expect(
    page.getByRole('status').filter({ hasText: 'Searching Hugging Face' }),
  ).toBeVisible();
  release();
  await expect(search).toBeEnabled();
  await expect(
    page.getByRole('link', { name: 'Open fixture/result' }),
  ).toBeVisible();
});

test('a slow default browse response cannot replace a submitted query', async ({
  page,
}) => {
  // Simulate a transport that completes despite abort. Wait for the app to
  // consume the late body and paint, not merely for the route to be released.
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : String(input),
        location.href,
      );
      if (
        url.pathname !== '/api/catalog/hf' ||
        url.searchParams.get('q') !== ''
      )
        return fetch(input, init);
      const response = await fetch(input, { ...init, signal: null });
      const json = response.json.bind(response);
      response.json = async () => {
        const body: unknown = await json();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            document.documentElement.dataset.browseConsumed = 'true';
          }),
        );
        return body;
      };
      return response;
    };
  });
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
      await route.fulfill({ json: [{ id: 'fixture/late-trending' }] });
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
  await expect(page.getByLabel('Open fixture/requested')).toBeVisible();
  release();
  await expect(page.locator('html')).toHaveAttribute(
    'data-browse-consumed',
    'true',
  );
  await expect(page.getByLabel('Open fixture/requested')).toBeVisible();
  await expect(page.getByLabel('Open fixture/late-trending')).toHaveCount(0);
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
  const format = page.getByRole('radio', { name: 'Safetensors', exact: true });
  await format.check();
  await expect.poll(() => calls.at(-1)?.get('format')).toBe('safetensors');
  const search = page.getByRole('textbox', { name: 'Catalog search' });
  await search.fill('https://huggingface.co/fixture/model-gguf/tree/main');
  await search.press('Enter');
  await expect(page.getByLabel('Open fixture/model-gguf')).toBeVisible();
  expect(calls.at(-1)?.has('format')).toBe(false);
  await expect(format).toBeChecked();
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
  await page.getByRole('link', { name: 'Open ' + repo, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`revision=${pinned}`));
  await expect.poll(() => manifestRevisions[0]).toBe(pinned);
  await page
    .getByRole('group', { name: 'Model detail sections' })
    .getByRole('button', { name: 'Files', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Choose variant', exact: true })
    .click();
  await expect.poll(() => variantRevisions[0]).toBe(pinned);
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
  await page.getByRole('radio', { name: 'Safetensors', exact: true }).check();
  const input = page.getByRole('textbox', { name: 'Catalog search' });
  await input.fill(repo);
  await input.press('Enter');
  await expect(page.getByLabel('Open ' + repo + '')).toBeVisible();
  await expect(
    page.getByRole('link', { name: /Open on Hugging Face/ }),
  ).toHaveAttribute('href', 'https://huggingface.co/' + repo);
});

for (const width of [320, 1280]) {
  test(`Discover keeps visible single-choice format and sort groups at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/#/models/discover');
    const format = page.getByRole('radiogroup', { name: 'Format' });
    await expect(
      format.locator('[data-filter-icon="gguf"].lucide-box'),
    ).toBeVisible();
    await expect(
      format.locator('[data-filter-icon="safetensors"].lucide-boxes'),
    ).toBeVisible();
    const all = format.getByRole('radio', { name: 'All formats' });
    await all.focus();
    await page.keyboard.press('ArrowRight');
    await expect(format.getByRole('radio', { name: 'GGUF' })).toBeChecked();
    await expect(all).not.toBeChecked();
    await expect(all).toBeEnabled();
    const sort = page.getByRole('radiogroup', { name: 'Sort', exact: true });
    const trending = sort.getByRole('radio', { name: 'Trending' });
    await expect(trending).toBeChecked();
    await trending.focus();
    await page.keyboard.press('ArrowRight');
    const popular = sort.getByRole('radio', { name: 'Most downloaded' });
    await expect(popular).toBeChecked();
    await expect(trending).not.toBeChecked();
    await expect(format.getByRole('radio', { name: 'GGUF' })).toBeChecked();
    for (const [label, group] of [
      ['Sort', sort],
      ['Format', format],
    ] as const) {
      const heading = page.getByText(label, { exact: true });
      const h = (await heading.boundingBox())!;
      const g = (await group.boundingBox())!;
      expect(h.y + h.height).toBeLessThanOrEqual(g.y);
      expect(h.x).toBeCloseTo(g.x);
      expect(
        await group.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
    await expect(
      page.getByRole('button', { name: 'Search', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Search on Hugging Face' }),
    ).toHaveCount(0);
    await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveCount(
      0,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

test('Discover keeps the sign-in chip pinned as model titles wrap', async ({
  page,
}) => {
  const publisher = 'PrismML';
  const name = 'UnusuallyLongModelNameThatMustWrapOnASmallScreen-27B-GGUF';
  const repo = publisher + '/' + name;
  await page.route('**/api/catalog/hf?*', (route) =>
    route.fulfill({ json: [{ id: repo, gated: 'auto' }] }),
  );
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/#/models/discover');
  const card = page.getByRole('group', { name: repo, exact: true });
  const title = card.getByRole('heading', { name, exact: true });
  await expect(title).toBeVisible();
  await expect(card.getByText(publisher, { exact: true })).toBeVisible();
  await expect(card.getByText('Hugging Face', { exact: true })).toHaveCount(0);
  await expect(
    card.getByText('Sign-in required', { exact: true }),
  ).toBeVisible();
  const layout = await card.evaluate((element) => {
    const rect = (selector: string) =>
      element.querySelector(selector)!.getBoundingClientRect();
    const title = element.querySelector('.model-tile-title')!;
    const badge = rect('[data-slot=badge]');
    return {
      wraps:
        rect('.model-tile-title').height >
        parseFloat(getComputedStyle(title).lineHeight) * 1.5,
      aboveTitle: badge.top < rect('.model-tile-title').top,
      titleStopsBeforeChip: rect('.model-tile-title').right < badge.left,
      alignedTop: Math.abs(badge.top - rect('.model-tile-icon').top) < 3,
      alignedRight:
        Math.abs(badge.right - rect('.model-tile-identity').right) < 3,
      noOverflow: element.scrollWidth <= element.clientWidth,
    };
  });
  expect(layout).toEqual({
    wraps: true,
    aboveTitle: true,
    titleStopsBeforeChip: true,
    alignedTop: true,
    alignedRight: true,
    noOverflow: true,
  });
});

test('Discover shows the publisher avatar and keeps an icon when it is unavailable', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf?*', (route) =>
    route.fulfill({
      json: [{ id: 'PrismML/Example' }, { id: 'MissingPublisher/Fallback' }],
    }),
  );
  const requestUrls: string[] = [];
  await page.route('https://huggingface.co/api/avatars/**', (route) => {
    const url = route.request().url();
    requestUrls.push(url);
    return url.endsWith('/PrismML')
      ? route.fulfill({
          contentType: 'image/svg+xml',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect x="10" y="10" width="20" height="20" fill="blue"/></svg>',
        })
      : route.fulfill({
          status: 404,
          headers: { 'Access-Control-Allow-Origin': '*' },
        });
  });
  await page.goto('/#/models/discover');
  const loaded = page.getByRole('group', {
    name: 'PrismML/Example',
    exact: true,
  });
  const missing = page.getByRole('group', {
    name: 'MissingPublisher/Fallback',
    exact: true,
  });
  await missing.scrollIntoViewIfNeeded();
  await expect(loaded.locator('img')).toBeVisible();
  const avatarFrame = loaded.locator('.model-tile-icon');
  await expect(avatarFrame).toHaveCSS('border-top-width', '0px');
  await expect(avatarFrame).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(avatarFrame.locator('svg')).toBeHidden();
  await expect(loaded.locator('img')).toHaveAttribute('loading', 'lazy');
  await expect(loaded.locator('img')).toHaveAttribute(
    'referrerpolicy',
    'no-referrer',
  );
  await expect
    .poll(() => requestUrls.some((url) => url.endsWith('/MissingPublisher')))
    .toBe(true);
  await expect(missing.locator('img')).toBeHidden();
  await expect(missing.locator('.model-tile-icon svg')).toBeVisible();
  await expect(missing.locator('.model-tile-icon')).toHaveCSS(
    'border-top-width',
    '1px',
  );
});

test('Discover puts the Hub task and format above the bottom-left icon stats', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/catalog/hf?*', (route) =>
    route.fulfill({
      json: [
        {
          id: 'fixture/Vision-8B-GGUF',
          pipeline_tag: 'image-text-to-text',
          tags: ['gguf'],
          likes: 1500,
          downloads: 410000,
          gated: 'auto',
        },
        { id: 'fixture/NotEnoughMetadata' },
      ],
    }),
  );
  await page.goto('/#/models/discover');
  const card = page.getByRole('group', {
    name: 'fixture/Vision-8B-GGUF',
    exact: true,
  });
  const tile = card.getByRole('link', {
    name: 'Open fixture/Vision-8B-GGUF',
    exact: true,
  });
  await expect(tile).toHaveAccessibleDescription(
    /Sign-in required.*Image-Text-to-Text.*GGUF.*8B parameters.*1.5K likes.*410K downloads/,
  );
  const meta = tile.locator('.discover-result-meta');
  const stats = tile.locator('.discover-result-metrics');
  await expect(
    meta.locator('.pattern-chip[title] svg path').first(),
  ).toBeVisible();
  await expect(
    meta.getByText('GGUF', { exact: true }).locator('.lucide-box'),
  ).toBeVisible();
  await expect(stats.locator('svg')).toHaveCount(3);
  expect(
    await stats
      .locator(':scope > span')
      .evaluateAll((metrics) =>
        metrics.map((metric) => metric.firstChild?.nodeName.toLowerCase()),
      ),
  ).toEqual(['svg', 'svg', 'svg']);

  const layout = await tile.evaluate((element) => {
    const box = (selector: string) =>
      element.querySelector(selector)!.getBoundingClientRect();
    return (
      box('.discover-result-meta').top > box('.model-tile-title').top &&
      box('.discover-result-metrics').top >
        box('.discover-result-meta').bottom &&
      box('.discover-result-metrics').left === box('.model-tile-icon').left
    );
  });
  expect(layout).toBe(true);
  const sparse = page.getByRole('group', {
    name: 'fixture/NotEnoughMetadata',
    exact: true,
  });
  await expect(sparse.locator('.discover-result-meta')).toHaveCount(0);
  await expect(sparse.locator('.discover-result-metrics svg')).toHaveCount(0);
});

test('hover and keyboard focus color only Discover metric icons', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf?*', (route) =>
    route.fulfill({
      json: [{ id: 'fixture/Color-8B-GGUF', likes: 7, downloads: 32 }],
    }),
  );
  await page.goto('/#/models/discover');
  const tile = page.getByRole('link', {
    name: 'Open fixture/Color-8B-GGUF',
    exact: true,
  });
  const metrics = tile.locator('[data-metric]');
  await expect(metrics).toHaveCount(3);
  const colors = () =>
    metrics.evaluateAll((nodes) =>
      nodes.map((node) => ({
        text: getComputedStyle(node).color,
        icon: getComputedStyle(node.querySelector('svg')!).color,
      })),
    );
  const rest = await colors();
  expect(rest.every((entry) => entry.text === entry.icon)).toBe(true);
  const dark = await page
    .locator('html')
    .evaluate((node) => node.classList.contains('dark'));
  const expected = dark
    ? ['rgb(134, 239, 172)', 'rgb(249, 168, 212)', 'rgb(147, 197, 253)']
    : ['rgb(21, 128, 61)', 'rgb(190, 24, 93)', 'rgb(29, 78, 216)'];
  await tile.locator('.model-tile-title').hover();
  await expect
    .poll(async () => (await colors()).map((entry) => entry.icon))
    .toEqual(expected);
  const hovering = await colors();
  expect(hovering.map((entry) => entry.text)).toEqual(
    rest.map((entry) => entry.text),
  );
  await page.mouse.move(0, 0);
  await expect.poll(colors).toEqual(rest);
  await page.keyboard.press('Tab');
  await tile.focus();
  await expect.poll(colors).toEqual(hovering);
  await expect(metrics.first().locator('svg')).toHaveCSS(
    'transition-duration',
    '0.14s',
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(metrics.first().locator('svg')).toHaveCSS(
    'transition-duration',
    '0s',
  );
});

test.describe('touch Discover cards', () => {
  test.use({
    viewport: devices['Pixel 7'].viewport,
    isMobile: true,
    hasTouch: true,
  });
  test('a touch hold highlights only the icons without navigating', async ({
    page,
  }) => {
    await page.route('**/api/catalog/hf?*', (route) =>
      route.fulfill({
        json: [{ id: 'fixture/Touch-8B-GGUF', likes: 7, downloads: 32 }],
      }),
    );
    await page.goto('/#/models/discover');
    const tile = page.getByRole('link', {
      name: 'Open fixture/Touch-8B-GGUF',
      exact: true,
    });
    await tile.scrollIntoViewIfNeeded();
    const title = await tile.locator('h2').boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const colors = () =>
      tile
        .locator('[data-metric]')
        .evaluateAll((metrics) =>
          metrics.map((metric) => [
            getComputedStyle(metric).color,
            getComputedStyle(metric.querySelector('svg')!).color,
          ]),
        );
    const resting = await colors();
    expect(resting).toHaveLength(3);
    expect(resting.every(([text, icon]) => text === icon)).toBe(true);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: title!.x + title!.width / 2, y: title!.y + title!.height / 2 },
      ],
    });
    await expect(tile).toHaveAttribute('data-touch-pressed', 'true');
    await expect
      .poll(async () => new Set((await colors()).map(([, icon]) => icon)).size)
      .toBe(3);
    expect((await colors()).map(([color]) => color)).toEqual(
      resting.map(([color]) => color),
    );
    await expect(page).toHaveURL(/#\/models\/discover$/);
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchCancel',
      touchPoints: [],
    });
    await expect(tile).not.toHaveAttribute('data-touch-pressed', 'true');
    await expect.poll(colors).toEqual(resting);
    await tile.tap();
    await expect(page).toHaveURL(/#\/models\/repo\/fixture\/Touch-8B-GGUF/);
  });
});
