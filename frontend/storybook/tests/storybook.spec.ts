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
