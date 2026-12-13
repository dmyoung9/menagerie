import { expect, test, type Page } from '@playwright/test';

async function ensureIsolated(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin === 'http://127.0.0.1:6007' &&
      !url.pathname.startsWith('/api/')
    )
      return route.continue();
    errors.push(`Unexpected request: ${url.origin}${url.pathname}`);
    return route.abort();
  });
  return errors;
}

for (const theme of ['dark', 'light']) {
  test(`every published canvas renders in ${theme}, with no application server`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90000);
    const errors = await ensureIsolated(page);
    const index = (await (await request.get('/index.json')).json()) as {
      entries: Record<string, { id: string; type: string }>;
    };
    const canvases = Object.values(index.entries).filter(
      ({ type }) => type === 'story',
    );
    expect(canvases.length).toBeGreaterThanOrEqual(20);
    for (const { id } of canvases) {
      await page.goto(
        `/iframe.html?id=${id}&viewMode=story&globals=theme:${theme}`,
      );
      await expect(page.locator('.storybook-demo')).toBeVisible();
      await expect(page.locator('html')).toHaveClass(
        theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b).*$/,
      );
      await expect(page.locator('.storybook-demo > *').first()).toBeAttached();
      await expect(page.locator('#error-message')).toBeHidden();
    }
    expect(errors).toEqual([]);
  });
}

test('the manager opens a real app button and its controls', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  await page.goto('/?path=/story/components-button--playground');
  const canvas = page.frameLocator('#storybook-preview-iframe');
  await expect(
    canvas.getByRole('button', { name: 'Load model' }),
  ).toBeVisible();
  await expect(page.getByRole('tab', { name: /Controls/ })).toBeVisible();
  await expect(page.getByRole('tab', { name: /Accessibility/ })).toBeVisible();
  await page.goto('/?path=/story/foundations-design-system--overview');
  await canvas.getByRole('link', { name: 'Colors' }).click();
  await expect(
    canvas.getByRole('heading', { name: 'Colors', exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('icon search, responsive selection, keyboard dismissal, and code controls', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto(
    '/iframe.html?id=foundations-design-system--icon-atlas&viewMode=story',
  );
  await page.getByRole('textbox', { name: 'Search icons' }).fill('message');
  await expect(page.getByText('MessageSquare', { exact: true })).toBeVisible();
  await expect(page.getByText('Server', { exact: true })).toBeHidden();
  await page.goto(
    '/iframe.html?id=menagerie-shared-patterns--pickers&viewMode=story',
  );
  const picker = page.getByRole('button', { name: 'Engine', exact: true });
  await picker.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Install this build first.')).toBeVisible();
  await dialog.getByRole('button', { name: /Prism/ }).click();
  await expect(picker).toContainText('Prism');
  await picker.click();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.goto(
    '/iframe.html?id=components-content-and-data--code&viewMode=story',
  );
  await expect(page.getByRole('button', { name: 'Copy code' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('event palettes match the real timeline icon and selected filter in both themes', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  for (const theme of ['dark', 'light']) {
    await page.goto(
      `/iframe.html?id=foundations-palettes-in-use--events&viewMode=story&globals=theme:${theme}`,
    );
    const request = page.locator('[data-palette="request"]');
    const filter = request.getByRole('button', {
      name: 'Requests',
      exact: true,
    });
    const mark = request.locator('[data-event-icon="request"]');
    await expect(filter.locator('.lucide-message-square')).toBeVisible();
    await expect(mark.locator('.lucide-message-square')).toBeVisible();
    const ink = await request
      .locator('[data-swatch="ink"]')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    const tint = await request
      .locator('[data-swatch="tint"]')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    const border = await request
      .locator('[data-swatch="border"]')
      .evaluate((el) => getComputedStyle(el).borderTopColor);
    await expect(filter).toHaveCSS('color', ink);
    await expect(filter).toHaveCSS('background-color', tint);
    await expect(filter).toHaveCSS('border-top-color', border);
    await expect(mark).toHaveCSS('color', ink);
    expect(
      await mark.evaluate(
        (el) => getComputedStyle(el, '::after').backgroundColor,
      ),
    ).toBe(tint);
    await filter.click();
    await expect(filter).toHaveAttribute('aria-pressed', 'false');
    await expect(filter).not.toHaveCSS('background-color', tint);
  }
  expect(errors).toEqual([]);
});

test('badge and chip proposal distinguishes shape, icons, and keyboard selection', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    '/iframe.html?id=foundations-design-proposals--badges-and-chips&viewMode=story',
  );
  const badges = page.getByRole('group', { name: 'Status badges, proposed' });
  const info = page.getByRole('group', { name: 'Information chips, proposed' });
  const next = page.getByRole('group', { name: 'Filter chips, proposed' });
  const current = page.getByRole('group', { name: 'Filter chips, current' });
  await expect(badges.getByText('Ready', { exact: true })).toHaveCSS(
    'border-radius',
    '4px',
  );
  for (const [label, icon] of [
    ['In progress', 'clock-fading'],
    ['Ready', 'check'],
    ['Cancelled', 'triangle-alert'],
    ['Needs attention', 'octagon-alert'],
    ['Stopped', 'ban'],
  ]) {
    await expect(
      badges.getByText(label, { exact: true }).locator(`.lucide-${icon}`),
    ).toBeVisible();
  }
  const labels = badges.or(info).or(next).locator('.proposal-label');
  expect(await labels.count()).toBe(9);
  const dimensions = await labels.evaluateAll((nodes) =>
    nodes.map((node) => {
      const css = getComputedStyle(node);
      return [
        css.fontSize,
        css.paddingTop,
        css.paddingRight,
        css.paddingBottom,
        css.paddingLeft,
        css.height,
      ];
    }),
  );
  expect(new Set(dimensions.map((value) => value.join(' ')))).toEqual(
    new Set(['12px 4px 8px 4px 8px 26px']),
  );
  const icons = await labels.locator('svg').evaluateAll((nodes) =>
    nodes.map((node) => {
      const css = getComputedStyle(node);
      return `${css.width} x ${css.height}`;
    }),
  );
  expect(icons).toHaveLength(8);
  expect(new Set(icons)).toEqual(new Set(['14px x 14px']));
  await expect(info.getByText('GGUF')).toHaveCSS('border-radius', '999px');
  await expect(info.getByText('GGUF').locator('svg')).toHaveCount(0);
  await expect(
    info.getByText('Image input').locator('.lucide-eye'),
  ).toBeVisible();
  const downloads = next.getByRole('button', { name: 'Model downloads' });
  await expect(
    next.getByRole('group', { name: 'Segmented filters' }),
  ).toHaveCSS('border-radius', '999px');
  await expect(downloads).toHaveAttribute('aria-pressed', 'true');
  await downloads.focus();
  await page.keyboard.press('Space');
  await expect(downloads).toHaveAttribute('aria-pressed', 'false');
  await expect(next.getByRole('button', { name: 'Requests' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(
    current.getByRole('button', { name: 'Model downloads' }),
  ).toHaveAttribute('aria-pressed', 'false');
  await expect(downloads.locator('.lucide-download')).toBeVisible();
  const together = page.getByRole('region', {
    name: 'Proposed components together',
  });
  const action = together.getByRole('button', { name: 'Download model' });
  await expect(together.getByRole('button', { name: 'Ready' })).toHaveCount(0);
  expect(
    Number.parseFloat(
      await action.evaluate((el) => getComputedStyle(el).height),
    ),
  ).toBeGreaterThan(26);
  await action.click();
  await expect(together.getByRole('status')).toHaveText(
    'Demo only: no download started.',
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  expect(errors).toEqual([]);
});

test('the segmented filter uses one neutral outline at phone and desktop sizes', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      '/iframe.html?id=foundations-design-proposals--segmented-filters&viewMode=story',
    );
    const rail = page.getByRole('group', { name: 'Event filters' });
    const buttons = rail.getByRole('button');
    const request = rail.getByRole('button', { name: 'Requests', exact: true });
    const download = rail.getByRole('button', {
      name: 'Downloads',
      exact: true,
    });
    await expect(buttons).toHaveCount(7);
    await expect(rail).toHaveCSS(
      'border-radius',
      width < 600 ? '14px' : '999px',
    );
    const bounds = (await rail.boundingBox())!;
    const segments = await buttons.evaluateAll((elements) =>
      elements.map((element) => {
        const { x, y, width } = element.getBoundingClientRect();
        return { x, y, width };
      }),
    );
    const rows = new Set(segments.map(({ y }) => y));
    expect(rows.size).toBe(width === 320 ? 4 : width === 390 ? 3 : 1);
    expect(
      segments.every(({ x, width }) => x + width <= bounds.x + bounds.width),
    ).toBe(true);
    await expect(request).toHaveAttribute('aria-pressed', 'true');
    await expect(download).toHaveAttribute('aria-pressed', 'true');
    const grouped = page.getByRole('region', {
      name: 'Option B: grouped pills',
    });
    const operations = grouped.getByRole('group', { name: 'Operations' });
    const resources = grouped.getByRole('group', { name: 'Resources' });
    const a = (await operations.boundingBox())!;
    const b = (await resources.boundingBox())!;
    expect(Math.abs(a.y - b.y) > 10).toBe(width < 600);
    await expect(operations.getByRole('button')).toHaveCount(3);
    await expect(resources.getByRole('button')).toHaveCount(3);
    for (const pill of [operations, resources]) {
      const layout = await pill.evaluate((el) => ({
        width: el.clientWidth,
        content: el.scrollWidth,
        positions: Array.from(el.querySelectorAll('button')).map(
          (btn) => btn.getBoundingClientRect().y,
        ),
      }));
      expect(layout.content).toBeLessThanOrEqual(layout.width);
      expect(new Set(layout.positions).size).toBe(1);
    }
    await resources.getByRole('button', { name: 'Models' }).click();
    await expect(rail.getByRole('button', { name: 'Models' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    for (const segment of [request, download]) {
      await expect(segment).toHaveCSS(
        'border-inline-start-color',
        'rgba(0, 0, 0, 0)',
      );
      await expect(segment).toHaveCSS('box-shadow', 'none');
    }
    const ink = (el: HTMLElement) => getComputedStyle(el).color;
    expect(await request.evaluate(ink)).not.toBe(await download.evaluate(ink));
    await rail.getByRole('button', { name: 'System', exact: true }).focus();
    await page.keyboard.press('Space');
    await expect(page.getByRole('status')).toContainText('System');
    await expect(request).toHaveAttribute('aria-pressed', 'true');
    await rail.getByRole('button', { name: 'All', exact: true }).click();
    await expect(request).toHaveAttribute('aria-pressed', 'false');
    await expect(download).toHaveAttribute('aria-pressed', 'false');
    await expect(page.getByRole('status')).toHaveText(
      'Showing all event types',
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  expect(errors).toEqual([]);
});
