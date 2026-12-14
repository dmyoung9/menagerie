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
  const picker = page.getByRole('combobox', {
    name: 'Engine',
    exact: true,
  });
  await picker.click();
  const options = page.getByRole('listbox');
  await expect(options).toBeVisible();
  await expect(options.getByText('Install this build first.')).toBeVisible();
  await expect(page.locator('[data-slot="drawer-popup"]')).toHaveCount(0);
  await options.getByRole('option', { name: /Prism/ }).click();
  await expect(picker).toContainText('Prism');
  await picker.click();
  await expect(options).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(options).toBeHidden();
  await expect(picker).toBeFocused();
  await page.goto(
    '/iframe.html?id=components-content-and-data--code&viewMode=story',
  );
  await expect(page.getByRole('button', { name: 'Copy code' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('event palette swatches still match timeline glyphs in both themes', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  for (const theme of ['dark', 'light']) {
    await page.goto(
      `/iframe.html?id=foundations-palettes-in-use--events&viewMode=story&globals=theme:${theme}`,
    );
    const request = page.locator('[data-palette="request"]');
    const mark = request.locator('[data-event-icon="request"]');
    await expect(mark.locator('.lucide-message-square')).toBeVisible();
    const color = (swatch: string) =>
      request
        .locator(`[data-swatch="${swatch}"]`)
        .evaluate((el) => getComputedStyle(el).backgroundColor);
    await expect(mark).toHaveCSS('color', await color('ink'));
    expect(
      await mark.evaluate(
        (el) => getComputedStyle(el, '::after').backgroundColor,
      ),
    ).toBe(await color('tint'));
    await expect(request.locator('[data-swatch="border"]')).toBeVisible();
    await expect(request.getByRole('button')).toHaveCount(0);
  }
  expect(errors).toEqual([]);
});

test('approved badges and chips have consistent sizing and are distinct from actions', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(
    '/iframe.html?id=foundations-design-proposals--badges-and-chips&viewMode=story',
  );
  const badges = page.getByRole('region', { name: 'Status badges' });
  const info = page.getByRole('region', { name: 'Information chips' });
  const together = page.getByRole('region', {
    name: 'Labels, filters, and actions together',
  });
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
  const files = page.getByRole('region', { name: 'File type chips' });
  const fileChips = files.locator('.pattern-chip[data-file-role]');
  await expect(fileChips).toHaveCount(8);
  const fills = await fileChips.evaluateAll((nodes) =>
    nodes.map((node) => getComputedStyle(node).backgroundColor),
  );
  expect(new Set(fills).size).toBe(8);
  const labels = badges
    .or(info)
    .or(files)
    .or(together)
    .locator('.pattern-label');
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
      ].join(' ');
    }),
  );
  expect(dimensions).toHaveLength(20);
  expect(new Set(dimensions)).toEqual(new Set(['12px 4px 8px 4px 8px 26px']));
  const icons = await labels.locator('svg').evaluateAll((nodes) =>
    nodes.map((node) => {
      const css = getComputedStyle(node);
      return `${css.width} x ${css.height}`;
    }),
  );
  expect(new Set(icons)).toEqual(new Set(['14px x 14px']));
  await expect(info.getByText('GGUF', { exact: true })).toHaveCSS(
    'border-radius',
    '999px',
  );
  await expect(
    info.getByText('GGUF', { exact: true }).locator('.lucide-box'),
  ).toBeVisible();
  await expect(
    info.getByText('Safetensors', { exact: true }).locator('.lucide-boxes'),
  ).toBeVisible();
  await expect(
    info.getByText('Image input').locator('.lucide-eye'),
  ).toBeVisible();
  await expect(badges.or(info).getByRole('button')).toHaveCount(0);
  await expect(page.getByText('Proposed', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Current', { exact: true })).toHaveCount(0);
  const action = together.getByRole('button', { name: 'Download model' });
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
  ).toBeLessThanOrEqual(320);
  await page.goto(
    '/iframe.html?id=foundations-palettes-in-use--outcomes&viewMode=story',
  );
  await expect(
    page.getByText('Stopped', { exact: true }).locator('.lucide-ban'),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('grouped pills wrap intact and keep toggle and radio behavior at phone and desktop sizes', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(
      '/iframe.html?id=foundations-design-proposals--segmented-filters&viewMode=story',
    );
    await expect(page.getByText('A · One grid', { exact: true })).toHaveCount(
      0,
    );
    const events = page.getByRole('region', { name: 'Event filter groups' });
    const operations = events.getByRole('group', { name: 'Operations' });
    const resources = events.getByRole('group', { name: 'Resources' });
    const allPill = events.getByRole('group', { name: 'All activity' });
    await expect(
      allPill.getByRole('button', { name: 'All', exact: true }),
    ).toBeVisible();
    await expect(allPill.getByRole('button')).toHaveCount(1);
    await expect(allPill.locator('.lucide-list-filter')).toBeVisible();
    if (width >= 390) {
      expect((await allPill.boundingBox())!.y).toBeCloseTo(
        (await operations.boundingBox())!.y,
      );
    }
    const formats = page.getByRole('group', { name: 'Model formats' });
    const availability = page.getByRole('radiogroup', {
      name: 'Model availability',
    });
    const a = (await operations.boundingBox())!;
    const b = (await resources.boundingBox())!;
    expect(Math.abs(a.y - b.y) > 10).toBe(width < 600);
    for (const pill of [operations, resources, formats, availability]) {
      await expect(pill).toHaveCSS('border-radius', '999px');
      const layout = await pill.evaluate((el) => ({
        width: el.clientWidth,
        content: el.scrollWidth,
        positions: Array.from(el.children).map(
          (segment) => segment.getBoundingClientRect().y,
        ),
      }));
      expect(layout.content).toBeLessThanOrEqual(layout.width);
      expect(new Set(layout.positions).size).toBe(1);
    }
    const request = operations.getByRole('button', { name: 'Requests' });
    const download = operations.getByRole('button', { name: 'Downloads' });
    for (const segment of [request, download]) {
      await expect(segment).toHaveAttribute('aria-pressed', 'true');
      await expect(segment).toHaveCSS('box-shadow', 'none');
    }
    await expect(request).toHaveCSS(
      'border-inline-end-color',
      'rgba(0, 0, 0, 0)',
    );
    await expect(download).toHaveCSS(
      'border-inline-start-color',
      'rgba(0, 0, 0, 0)',
    );
    const edgeColor = await request.evaluate(
      (el) => getComputedStyle(el).borderBlockStartColor,
    );
    await expect(request).toHaveCSS('border-inline-start-color', edgeColor);
    await expect(download).not.toHaveCSS('border-block-start-color', edgeColor);
    const system = operations.getByRole('button', { name: 'System' });
    const inactiveColor = await system.evaluate(
      (el) => getComputedStyle(el).borderBlockStartColor,
    );
    await expect(system).toHaveCSS('border-inline-end-color', inactiveColor);
    await expect(request).toHaveCSS('border-inline-end-width', '0px');
    await expect(download).toHaveCSS('border-inline-start-width', '0px');
    expect(
      await download.evaluate((el) => getComputedStyle(el, '::before').content),
    ).toBe('none');
    const left = (await request.boundingBox())!;
    const right = (await download.boundingBox())!;
    expect(left.x + left.width).toBeCloseTo(right.x);
    expect(
      await request.evaluate((el) => getComputedStyle(el, '::after').content),
    ).toBe('none');
    const downloadEdge = await download.evaluate(
      (el) => getComputedStyle(el).borderBlockStartColor,
    );
    expect(
      await download.evaluate(
        (el) => getComputedStyle(el, '::after').backgroundColor,
      ),
    ).toBe(downloadEdge);
    await system.click();
    expect(
      await download.evaluate((el) => getComputedStyle(el, '::after').content),
    ).toBe('none');
    const outcome = events.getByRole('group', { name: 'Outcome', exact: true });
    const failed = outcome.getByRole('button', { name: 'Failed or warning' });
    const completed = outcome.getByRole('button', { name: 'Completed' });
    await failed.click();
    await completed.click();
    await expect(failed).toHaveAttribute('aria-pressed', 'true');
    await expect(completed).toHaveAttribute('aria-pressed', 'true');
    await expect(system).not.toHaveCSS(
      'border-inline-end-color',
      inactiveColor,
    );
    await expect(system).toHaveCSS(
      'border-inline-start-color',
      'rgba(0, 0, 0, 0)',
    );
    const ink = (el: HTMLElement) => getComputedStyle(el).color;
    expect(await request.evaluate(ink)).not.toBe(await download.evaluate(ink));
    await resources.getByRole('button', { name: 'Models' }).focus();
    await page.keyboard.press('Space');
    await expect(events.getByRole('status')).toContainText(
      'Requests, Downloads, System, Models',
    );
    await allPill.getByRole('button', { name: 'All', exact: true }).click();
    await expect(
      allPill.getByRole('button', { name: 'All', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(failed).toHaveAttribute('aria-pressed', 'false');
    await expect(completed).toHaveAttribute('aria-pressed', 'false');
    await expect(
      events.getByRole('button', { name: 'Clear filters' }),
    ).toHaveCount(0);
    await expect(events.getByRole('status')).toHaveText(
      'Showing all event types',
    );
    await formats.getByRole('button', { name: 'Safetensors' }).click();
    for (const name of ['GGUF', 'Safetensors']) {
      await expect(formats.getByRole('button', { name })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
    }
    const any = availability.getByRole('radio', { name: 'Any' });
    await expect(any).toBeChecked();
    await any.focus();
    await page.keyboard.press('ArrowRight');
    await expect(
      availability.getByRole('radio', { name: 'Installed', exact: true }),
    ).toBeChecked();
    await expect(any).not.toBeChecked();
    await expect(
      formats.getByRole('button', { name: 'Safetensors' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  expect(errors).toEqual([]);
});

test('motion proposals animate only deliberate grid and timeline changes', async ({
  page,
}) => {
  const errors = await ensureIsolated(page);
  await page.addInitScript(() => {
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      if (this.hasAttribute('data-motion-item')) {
        const data = document.documentElement.dataset;
        data.motionCalls = String(Number(data.motionCalls ?? 0) + 1);
        const frames = args[0] as Keyframe[];
        const options = args[1] as KeyframeAnimationOptions;
        data.lastMotionOpacity = String(frames[0]?.opacity);
        const batch = JSON.parse(data.motionBatch ?? '[]');
        batch.push({
          delay: options.delay,
          transforms: frames.map((frame) => frame.transform),
        });
        data.motionBatch = JSON.stringify(batch);
      }
      return animate.apply(this, args);
    };
  });
  const calls = () =>
    page.locator('html').getAttribute('data-motion-calls').then(Number);
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(
    '/iframe.html?id=foundations-motion-proposals--model-grid&viewMode=story',
  );
  const grid = page.locator('[aria-label="Sample model grid"]');
  await expect(grid.locator('[data-motion-item]')).toHaveCount(6);
  expect(await calls()).toBe(0);
  await expect(page.getByRole('radio', { name: 'Make room' })).toBeChecked();
  await page.getByRole('button', { name: 'Simulate new model' }).click();
  await expect(grid.locator('[data-motion-item]')).toHaveCount(7);
  await expect(grid.locator('[data-motion-item]').first()).toHaveAttribute(
    'data-motion-item',
    'nova',
  );
  expect(await calls()).toBe(7);
  await page.getByRole('button', { name: 'Reset new model' }).click();
  await expect(grid.locator('[data-motion-item]')).toHaveCount(6);
  const animations = () =>
    page.locator('html').evaluate((element) => {
      const html = element as HTMLElement;
      const batch = JSON.parse(html.dataset.motionBatch ?? '[]') as Array<{
        delay: number;
        transforms: string[];
      }>;
      delete html.dataset.motionBatch;
      return batch;
    });
  const stagger = page.getByRole('checkbox', { name: 'Stagger' });
  const pop = page.getByRole('radio', { name: 'Pop & settle' });
  const makeRoom = page.getByRole('radio', { name: 'Make room' });
  await expect(stagger).not.toBeChecked();
  expect((await animations()).every(({ delay }) => delay === 0)).toBe(true);
  await pop.check();
  const popEntrance = await animations();
  expect(popEntrance).toHaveLength(6);
  expect(popEntrance.every(({ delay }) => delay === 0)).toBe(true);
  expect(popEntrance[0]?.transforms).toEqual([
    'scale(0.2)',
    'scale(1.12)',
    'scale(1)',
  ]);
  await stagger.check();
  expect((await animations()).map(({ delay }) => delay)).toEqual([
    0, 23, 46, 69, 92, 115,
  ]);
  await page.getByRole('button', { name: 'Reverse order' }).click();
  await expect(grid.locator('[data-motion-item]').first()).toHaveAttribute(
    'data-motion-item',
    'iris',
  );
  expect((await animations())[0]?.transforms[1]).toContain('scale(0.7)');
  await page.getByRole('button', { name: 'Reverse order' }).click();
  await animations();
  await makeRoom.check();
  expect((await animations()).map(({ delay }) => delay)).toEqual([
    0, 12, 24, 36, 48, 60,
  ]);
  await stagger.uncheck();
  expect((await animations()).map(({ delay }) => delay)).toEqual(
    Array(6).fill(0),
  );
  const beforeReverse = await calls();
  await page.getByRole('button', { name: 'Reverse order' }).click();
  await expect(grid.locator('[data-motion-item]').first()).toHaveAttribute(
    'data-motion-item',
    'iris',
  );
  expect(await calls()).toBeGreaterThan(beforeReverse);
  await expect(page.locator('html')).toHaveAttribute(
    'data-last-motion-opacity',
    'undefined',
  );
  await page.getByRole('button', { name: 'Vision only' }).click();
  await expect(grid.locator('[data-motion-item]')).toHaveCount(3);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  await page.getByRole('button', { name: 'Reduce motion' }).click();
  const reduced = await calls();
  await page.getByRole('button', { name: 'Reverse order' }).click();
  expect(await calls()).toBe(reduced);
  await page.getByRole('button', { name: 'Reduce motion' }).click();
  expect(await calls()).toBe(reduced);

  await page.goto(
    '/iframe.html?id=foundations-motion-proposals--event-timeline&viewMode=story',
  );
  const timeline = page.getByRole('list', { name: 'Sample timeline' });
  await expect(timeline.getByRole('listitem')).toHaveCount(4);
  expect(await calls()).toBe(0);
  await page.getByRole('button', { name: 'Simulate new event' }).click();
  await expect(timeline.getByRole('listitem')).toHaveCount(5);
  expect(await calls()).toBe(1);
  await page.getByRole('button', { name: 'Reset event' }).click();
  await expect(timeline.getByRole('listitem')).toHaveCount(4);
  await page.getByRole('radio', { name: 'Make room' }).check();
  await page.getByRole('button', { name: 'Simulate new event' }).click();
  await expect(timeline.getByRole('listitem')).toHaveCount(5);
  expect(await calls()).toBe(6);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Requests only' }).click();
  await expect(timeline.getByRole('listitem')).toHaveCount(3);
  expect(await calls()).toBe(6);
  expect(errors).toEqual([]);
});
