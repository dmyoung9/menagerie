import { pickOption } from './pick-option';
import { test, expect } from './fixtures';
import type { Page } from '@playwright/test';

const REPO = 'fixture/model';

test('a missing model card script leaves Discover navigation and repository files usable', async ({
  page,
}) => {
  let missingBundle = false;
  await page.route(
    /\/safe-markdown(?:-[^/?]+\.js|\.tsx)(?:\?.*)?$/,
    (route) => {
      missingBundle = true;
      return route.fulfill({ status: 404, body: 'Not found' });
    },
  );
  await page.goto('/#/models/discover');
  await page.getByRole('link', { name: 'Open ' + REPO, exact: true }).click();
  await expect(
    page.getByText('Could not display the model card.'),
  ).toBeVisible();
  expect(missingBundle).toBe(true);
  await expect(page.getByRole('button', { name: 'Reload page' })).toBeVisible();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: 'Select all visible files' }),
  ).toBeVisible();
});

test('labels gated models and disables download controls before queuing work', async ({
  page,
  fixture,
}) => {
  fixture.gatedRepository = 'manual';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/models/discover');
  const card = page.getByRole('group', { name: REPO, exact: true });
  const chip = page.getByText('Sign-in required', { exact: true });
  await expect(
    card.getByText('Sign-in required', { exact: true }),
  ).toBeVisible();
  await expect(card.getByRole('link')).toHaveCount(1);
  await card.getByRole('link', { name: 'Open ' + REPO, exact: true }).click();
  await expect(page.getByRole('button', { name: 'About' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(chip).toBeVisible();
  await page.getByRole('button', { name: 'Files' }).click();
  await expect(chip).toBeVisible();
  await expect(page.getByText(/Downloads are disabled until/)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Choose variant', exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('checkbox', { name: 'Select all visible files' })
    .click();
  await expect(
    page.getByRole('button', { name: 'Download selected', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('button', { name: 'Retry failed files', exact: true }),
  ).toBeDisabled();
  expect(
    fixture.writes.some((write) => write.path === '/api/downloads/files'),
  ).toBe(false);
});

test('reports an immediate download failure only in a toast', async ({
  page,
  fixture,
}) => {
  fixture.downloadFailure = 'The file could not be downloaded.';
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  await page
    .getByRole('checkbox', { name: 'Select all visible files' })
    .click();
  await page
    .getByRole('button', { name: 'Download selected', exact: true })
    .click();
  const notification = page.locator('[data-sonner-toast]').filter({
    hasText: 'Download failed',
  });
  await expect(notification).toContainText('The file could not be downloaded.');
  await expect(page.getByText('Download complete')).toHaveCount(0);
  await expect(page.getByText('Download failed: fixture/model')).toHaveCount(0);
});

test('completed acquisition refreshes file inventory', async ({
  page,
  fixture,
}) => {
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  await page
    .getByRole('checkbox', { name: 'Select all visible files' })
    .click();
  const before = fixture.writes.filter(
    (w) => w.path === '/api/downloads/manifest',
  ).length;
  await page
    .getByRole('button', { name: 'Download selected', exact: true })
    .click();
  await expect
    .poll(() =>
      fixture.registry.jobs.some((j) => j.operation === 'download_files'),
    )
    .toBe(true);
  fixture.registry.jobs = fixture.registry.jobs.map((j) =>
    j.operation === 'download_files' ? { ...j, state: 'SUCCEEDED' } : j,
  );
  await expect
    .poll(
      () =>
        fixture.writes.filter((w) => w.path === '/api/downloads/manifest')
          .length,
      { timeout: 12000 },
    )
    .toBeGreaterThan(before);
});

function rows(page: Page) {
  return page.locator('tbody tr');
}

/** The visible group-name cell of a row (the column after the checkbox). */
function nameCell(page: Page, index: number) {
  return rows(page).nth(index).locator('td').nth(1);
}

/** Assert the table shows exactly these group names, in this order. */
async function pickFileOption(page: Page, label: string, choice: string) {
  const trigger = page.getByLabel(label, { exact: true });
  await pickOption(trigger, { label: choice });
  await expect(trigger).toContainText(choice);
}

async function expectRowNames(page: Page, expected: string[]) {
  for (const [i, name] of expected.entries())
    await expect(nameCell(page, i)).toContainText(name);
}

test('file type chips use distinct readable ink, tints, and outlines', async ({
  page,
}) => {
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  const chips = page
    .getByRole('table', { name: 'Repository files' })
    .locator('.pattern-chip[data-file-role]');
  await expect(chips).toHaveCount(5);
  const styles = await chips.evaluateAll((elements) => {
    const context = document
      .createElement('canvas')
      .getContext('2d', { colorSpace: 'srgb' })!;
    const pixel = () => context.getImageData(0, 0, 1, 1).data;
    const luminance = ([r, g, b]: Uint8ClampedArray) => {
      const channels = [r, g, b].map((channel) => {
        const x = channel / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const paint = (color: string) => {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    };
    const alpha = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      paint(color);
      return pixel()[3];
    };
    return elements.map((element) => {
      const { backgroundColor, color, borderTopColor, borderTopWidth } =
        getComputedStyle(element);
      const tintAlpha = alpha(backgroundColor);
      const borderAlpha = alpha(borderTopColor);
      const ancestors: Element[] = [];
      for (
        let node: Element | null = element;
        node;
        node = node.parentElement
      ) {
        ancestors.unshift(node);
      }
      context.clearRect(0, 0, 1, 1);
      paint(
        getComputedStyle(document.documentElement).colorScheme === 'dark'
          ? 'black'
          : 'white',
      );
      for (const node of ancestors)
        paint(getComputedStyle(node).backgroundColor);
      const background = luminance(pixel());
      paint(color);
      const foreground = luminance(pixel());
      return {
        role: element.getAttribute('data-file-role'),
        backgroundColor,
        color,
        borderTopWidth,
        tintAlpha,
        borderAlpha,
        contrast:
          (Math.max(background, foreground) + 0.05) /
          (Math.min(background, foreground) + 0.05),
      };
    });
  });
  for (const style of styles) {
    expect(style.color).not.toBe('rgb(255, 255, 255)');
    expect(style.tintAlpha).toBeGreaterThan(0);
    expect(style.tintAlpha).toBeLessThan(255);
    expect(style.borderTopWidth).toBe('1px');
    expect(style.borderAlpha).toBeGreaterThan(0);
    expect(style.contrast).toBeGreaterThanOrEqual(4.5);
  }
  expect(new Set(styles.map((style) => style.backgroundColor)).size).toBe(
    new Set(styles.map((style) => style.role)).size,
  );
});

function selectAll(page: Page) {
  return page.getByRole('checkbox', { name: 'Select all visible files' });
}

function setHash(page: Page, hash: string) {
  page.evaluate((h: string) => {
    window.location.hash = h;
  }, hash);
}

const hashDev = `#/models/repo/${REPO}?revision=dev&returnTo=models/discover`;

test('renders the repository page, README card, and files table', async ({
  page,
  fixture,
}) => {
  await page.goto(
    `/#/models/repo/${REPO}?revision=main&returnTo=models/discover`,
  );
  await expect(
    page.getByRole('heading', { name: 'model', exact: true }),
  ).toBeVisible();
  await expect(page.locator('.repository-hero')).not.toContainText('Revision');
  await expect(rows(page)).toHaveCount(5);
  // All five groups are present; the first/last of the default file sort
  // are unambiguous across locales.
  await expect(nameCell(page, 0)).toContainText('config.json');
  await expect(nameCell(page, 4)).toContainText('tokenizer.model');
  await expect(
    page
      .getByRole('table', { name: 'Repository files' })
      .locator('.pattern-chip[data-file-role="weights"]')
      .first(),
  ).toHaveText('Weights');
  await expect(page.locator('table')).toContainText('model-7B-Q4_K_M');
  await expect(page.locator('table')).toContainText(
    'model-7B.projector.safetensors',
  );
  // The initial POST must have carried the repo + revision and the token.
  expect(
    fixture.writes.find((w) => w.path === '/api/downloads/manifest')?.body,
  ).toMatchObject({ repo: REPO, revision: 'main' });

  // Downloaded rows use an accessible check, other states are quiet.
  const table = page.getByRole('table', { name: 'Repository files' });
  await expect(
    table.getByText('Downloaded', { exact: true }).last(),
  ).toBeAttached();
  await expect(table).not.toContainText('Not downloaded');
  await expect(
    table.getByRole('button', {
      name: 'Download tokenizer.model',
      exact: true,
    }),
  ).toBeVisible();

  // The select-all checkbox renders with nothing selected (drawer closed).
  await expect(selectAll(page)).toBeVisible();
  await expect(selectAll(page)).not.toHaveAttribute('data-checked');

  await page.getByRole('button', { name: 'About', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Model card' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Example Model', level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Usage', level: 2 }),
  ).toBeVisible();
  await expect(
    page.getByText('A small fixture model used only by tests.'),
  ).toBeVisible();
  await expect(page.getByText('Run it with')).toBeVisible();
  await expect(page.getByRole('link', { name: 'HuggingFace' })).toHaveAttribute(
    'href',
    'https://huggingface.co/fixture/model',
  );

  // Back button honors returnTo.
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Model card' })).toBeHidden();
  await expect(selectAll(page)).toBeVisible();
  await page.getByRole('link', { name: 'Back to Discover' }).click();
  await expect(page).toHaveURL(/#\/models\/discover$/);
});

test('selects files with an indeterminate select-all and downloads them', async ({
  page,
  fixture,
}) => {
  await page.goto(
    `/#/models/repo/${REPO}?revision=main&returnTo=models/discover`,
  );
  await expect(rows(page)).toHaveCount(5);

  // Initially nothing is selected; select-all is neither checked nor indeterminate.
  await expect(selectAll(page)).not.toHaveAttribute('data-checked');
  await expect(selectAll(page)).not.toHaveAttribute('data-indeterminate');
  await expect(
    page.getByRole('group', { name: 'Selected file actions' }),
  ).toHaveCount(0);

  // Select-all selects every visible group (6 required files in total).
  await selectAll(page).click();
  await expect(selectAll(page)).toHaveAttribute('data-checked');
  await expect(
    page.getByText('6 files selected \u00b7 12.0 GiB to download'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Retry failed files' }),
  ).toBeVisible();

  // Select-all again deselects the visible groups.
  await selectAll(page).click();
  await expect(selectAll(page)).not.toHaveAttribute('data-checked');
  await expect(selectAll(page)).not.toHaveAttribute('data-indeterminate');
  await expect(
    page.getByRole('group', { name: 'Selected file actions' }),
  ).toHaveCount(0);

  // One group selected -> indeterminate select-all.
  await page
    .getByRole('checkbox', {
      name: 'Select model-7B-Q4_K_M and all required files',
    })
    .click();
  await expect(selectAll(page)).not.toHaveAttribute('data-checked');
  await expect(selectAll(page)).toHaveAttribute('data-indeterminate');
  await expect(
    page.getByText('2 files selected \u00b7 4.0 GiB to download'),
  ).toBeVisible();

  // A partial selection makes select-all select everything.
  await selectAll(page).click();
  await expect(selectAll(page)).toHaveAttribute('data-checked');
  await expect(
    page.getByText('6 files selected \u00b7 12.0 GiB to download'),
  ).toBeVisible();
  await page
    .getByRole('checkbox', {
      name: 'Select Model weights and all required files',
    })
    .click();
  await page
    .getByRole('checkbox', { name: 'Select model-7B.projector.safetensors' })
    .click();
  await expect(selectAll(page)).not.toHaveAttribute('data-checked');
  await expect(selectAll(page)).toHaveAttribute('data-indeterminate');
  await expect(
    page.getByText('4 files selected \u00b7 4.0 GiB to download'),
  ).toBeVisible();

  // Download the selection.
  await page.getByRole('button', { name: 'Download selected' }).click();
  await expect(
    page.getByRole('progressbar', {
      name: 'Progress for Download files from ' + REPO,
    }),
  ).toHaveAttribute('aria-valuetext', 'Queued');

  const write = fixture.writes.find((w) => w.path === '/api/downloads/files');
  const payload = write?.body as {
    repo: string;
    revision: string;
    selected: string[];
  };
  expect(payload).toMatchObject({
    repo: REPO,
    revision: 'main',
  });
  // `selected` order follows the (locale-dependent) table order, so compare
  // the group ids without regard to order.
  expect((payload?.selected ?? []).slice().sort()).toEqual([
    'config.json',
    'gguf-7B-Q4_K_M-2',
    'tokenizer.model',
  ]);
  expect(fixture.registry.jobs).toHaveLength(1);
  expect(fixture.registry.jobs[0]).toMatchObject({
    operation: 'download_files',
    repo: REPO,
    state: 'QUEUED',
  });
  expect(fixture.unexpected, 'Every API request must be intercepted').toEqual(
    [],
  );
});

test('sorts and filters the files table', async ({ page }) => {
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  await expect(rows(page)).toHaveCount(5);
  // No active filters: "Clear filters" is disabled.
  await expect(
    page.getByRole('button', { name: 'Clear filters' }),
  ).toBeDisabled();

  // Sort by local status (not downloaded, downloading, downloaded, failed).
  await page.getByRole('button', { name: 'Sort by Downloaded' }).click();
  await expect(
    page.getByRole('columnheader', { name: 'Sort by Downloaded' }),
  ).toHaveAttribute('aria-sort', 'ascending');
  await expectRowNames(page, [
    'model-7B-Q4_K_M',
    'tokenizer.model',
    'model-7B.projector.safetensors',
    'config.json',
    'Model weights',
  ]);

  // Sort by size, then flip to ascending.
  await page.getByRole('button', { name: 'Sort by Size' }).click();
  await expectRowNames(page, [
    'model-7B-Q4_K_M',
    'Model weights',
    'model-7B.projector.safetensors',
    'tokenizer.model',
    'config.json',
  ]);
  await page.getByRole('button', { name: 'Sort by Size' }).click();
  await expectRowNames(page, [
    'config.json',
    'tokenizer.model',
    'model-7B.projector.safetensors',
    'Model weights',
    'model-7B-Q4_K_M',
  ]);

  const status = page.getByRole('combobox', {
    name: 'Local status',
    exact: true,
  });
  await status.focus();
  await status.press('Enter');
  const picker = page.getByRole('listbox');
  await expect(picker).toBeVisible();
  await expect(
    picker.getByRole('option', { name: 'All', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(status).toBeFocused();
  await expect(rows(page)).toHaveCount(5);
  await pickFileOption(page, 'Quantization', 'Q4_K');
  await expectRowNames(page, ['model-7B-Q4_K_M']);
  await pickFileOption(page, 'Quantization', 'All quants');

  // Filter by local status: failed -> only the safetensors bundle.
  await pickFileOption(page, 'Local status', 'Failed');
  await expect(rows(page)).toHaveCount(1);
  await expectRowNames(page, ['Model weights']);
  await expect(page.getByText('1 of 5 rows')).toBeVisible();

  // Filter by not-downloaded: the two not-downloaded groups.
  await pickFileOption(page, 'Local status', 'Not downloaded');
  await expect(rows(page)).toHaveCount(2);
  await expectRowNames(page, ['tokenizer.model', 'model-7B-Q4_K_M']);

  // Search filters names and member files.
  await pickFileOption(page, 'Local status', 'All');
  await expect(rows(page)).toHaveCount(5);
  await page.getByLabel('Filter repository files').fill('config');
  await expect(rows(page)).toHaveCount(1);
  await expectRowNames(page, ['config.json']);
  await page.getByLabel('Filter repository files').fill('');
  await expect(rows(page)).toHaveCount(5);

  // File-type filter.
  await pickFileOption(page, 'File type', 'Configuration');
  await expect(rows(page)).toHaveCount(1);
  await expectRowNames(page, ['config.json']);
  await expect(
    page.getByRole('button', { name: 'Clear filters' }),
  ).toBeEnabled();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(rows(page)).toHaveCount(5);
});

test('long repository quant picker supports search without changing the filter on cancel', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const names = Array.from(
    { length: 15 },
    (_, index) => `Fixture-Q${index + 1}.gguf`,
  );
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({
      json: {
        repo: REPO,
        revision: 'main',
        files: names.map((name) => ({
          name,
          size: 2048,
          status: 'not_downloaded',
        })),
        groups: names.map((name) => ({
          id: name,
          name,
          kind: 'standalone',
          required: [name],
          complete: true,
          local_status: { [name]: 'not_downloaded' },
          downloaded_count: 0,
          failed_count: 0,
          downloading_count: 0,
        })),
      },
    }),
  );
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  await expect(rows(page)).toHaveCount(15);
  const trigger = page.getByLabel('Quantization', { exact: true });
  await trigger.click();
  const picker = page.locator('[data-slot="option-picker-list"]');
  await expect(picker).toBeVisible();
  await expect(page.locator('[data-slot="drawer-popup"]')).toHaveCount(0);
  const search = picker.getByRole('combobox', {
    name: 'Search quantization choices',
  });
  await search.fill('no result');
  await expect(picker.getByText('No matching choices.')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText('All quants');
  await expect(rows(page)).toHaveCount(15);

  await trigger.click();
  await expect(search).toHaveValue('');
  await search.fill('Q15');
  await picker.getByRole('option', { name: 'Q15', exact: true }).click();
  await expect(picker).toBeHidden();
  await expect(rows(page)).toHaveCount(1);
  await expectRowNames(page, ['Fixture-Q15.gguf']);
  await expect(page.locator('select:visible')).toHaveCount(0);
});

test('guards revision changes when a selection is in flight', async ({
  page,
  fixture,
}) => {
  await page.goto(
    `/#/models/repo/${REPO}?revision=main&returnTo=models/discover`,
  );
  await expect(rows(page)).toHaveCount(5);

  // Make a selection against the main revision.
  await page
    .getByRole('checkbox', {
      name: 'Select model-7B-Q4_K_M and all required files',
    })
    .click();
  await expect(
    page.getByText('2 files selected \u00b7 4.0 GiB to download'),
  ).toBeVisible();

  // Navigating to a different revision prompts before applying.
  setHash(page, hashDev);
  await expect(
    page.getByText('Change revision?', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('Your file selection belongs to main'),
  ).toBeVisible();
  await expect(
    page.getByText(
      'Changing revision clears the selection; downloaded files are kept',
    ),
  ).toBeVisible();
  // The manifest is still on main while confirmation is open.
  expect(
    fixture.writes.filter((w) => w.path === '/api/downloads/manifest').at(-1)
      ?.body,
  ).toMatchObject({ revision: 'main' });

  // "Keep revision" returns to the selected revision without clearing it.
  await page.getByRole('button', { name: 'Keep revision' }).click();
  await expect(page).toHaveURL(/revision=main$/);
  await expect(
    page.getByText('2 files selected \u00b7 4.0 GiB to download'),
  ).toBeVisible();

  // "Change revision" clears the selection and fetches the new revision.
  setHash(page, hashDev);
  await expect(
    page.getByText('Change revision?', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Change revision' }).click();
  await expect(
    page.getByText('Change revision?', { exact: true }),
  ).toBeHidden();
  await expect(
    page.getByRole('group', { name: 'Selected file actions' }),
  ).toHaveCount(0);
  await expect
    .poll(
      () =>
        fixture.writes
          .filter((w) => w.path === '/api/downloads/manifest')
          .at(-1)?.body,
    )
    .toMatchObject({ revision: 'dev' });
  await expect(
    page.getByText('2 files selected \u00b7 4.0 GiB to download'),
  ).toBeHidden();
});

test('mobile model cards render mixed Markdown and publisher HTML safely', async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 790 });
  await page.route('**/api/catalog/hf/readme?**', (route) =>
    route.fulfill({
      json: {
        repo: REPO,
        revision: 'main',
        content: [
          '---',
          'license: synthetic-fixture',
          '---',
          '# Quick start',
          '',
          '<div style="margin:0" class="publisher-layout">',
          '<p><em>See <a href="guide.md">the fixture guide</a> first.</em></p>',
          '<ul><li>Choose a variant</li><li>Check your available memory</li></ul>',
          '</div>',
          '',
          '<details><summary>Advanced settings</summary>',
          '',
          '**Context size** is measured in tokens.',
          '',
          '</details>',
          '',
          'Back to [the start](#quick-start).',
          '',
          '```html',
          '<div>Keep this code literal.</div>',
          '```',
        ].join('\n'),
      },
    }),
  );
  await page.goto(`/#/models/repo/${REPO}?revision=main&view=about`);
  const article = page.getByRole('article', {
    name: `Model README for ${REPO}`,
  });
  await expect(
    article.getByRole('heading', { name: 'Quick start' }),
  ).toHaveAttribute('id', 'hf-quick-start');
  await expect(
    article.getByRole('link', { name: 'the fixture guide' }),
  ).toHaveAttribute('href', `https://huggingface.co/${REPO}/raw/main/guide.md`);
  await expect(article.getByRole('listitem').first()).toContainText(
    'Choose a variant',
  );
  await expect(article).not.toContainText('synthetic-fixture');
  await expect(article.locator('[style], .publisher-layout')).toHaveCount(0);
  await article.getByText('Advanced settings', { exact: true }).click();
  await expect(
    article.locator('strong').getByText('Context size'),
  ).toBeVisible();
  await expect(article.locator('pre')).toContainText(
    '<div>Keep this code literal.</div>',
  );
  const currentUrl = page.url();
  await article.getByRole('link', { name: 'the start' }).click();
  await expect(page).toHaveURL(currentUrl);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);
});

test('a repository download icon queues only its row', async ({
  page,
  fixture,
}) => {
  await page.goto(`/#/models/repo/${REPO}?revision=main`);
  await page
    .getByRole('checkbox', {
      name: 'Select model-7B-Q4_K_M and all required files',
    })
    .click();
  await page
    .getByRole('button', { name: 'Download tokenizer.model', exact: true })
    .click();
  await expect
    .poll(
      () => fixture.writes.find((w) => w.path === '/api/downloads/files')?.body,
    )
    .toMatchObject({ selected: ['tokenizer.model'] });
});

test('Discover groups repository folders and shows batch actions above the shared table only on selection', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto('/#/models/repo/fixture/folders?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  const actions = page.getByRole('group', { name: 'Selected file actions' });
  const name = 'decoders/dong/config.json';
  const pick = table.getByRole('checkbox', {
    name: 'Select ' + name,
    exact: true,
  });
  const open = (path: string) =>
    table.getByRole('button', { name: 'Expand ' + path, exact: true });
  const close = (path: string) =>
    table.getByRole('button', { name: 'Collapse ' + path, exact: true });
  await expect(open('decoders')).toHaveAttribute('aria-expanded', 'false');
  await expect(actions).toHaveCount(0);
  await expect(pick).toHaveCount(0);
  await open('decoders').click();
  await open('decoders/dong').click();
  await pick.click();
  await expect(actions).toBeVisible();
  expect(
    await actions.evaluate(
      (bar) =>
        !!(
          bar.compareDocumentPosition(
            document.querySelector('[aria-label="Repository files"]')!,
          ) & Node.DOCUMENT_POSITION_FOLLOWING
        ),
    ),
  ).toBe(true);
  await close('decoders').click();
  await expect(pick).toHaveCount(0);
  await expect(actions).toContainText('1 outside current view');
  await page
    .getByRole('searchbox', { name: 'Filter repository files' })
    .fill('dong/config');
  await expect(pick).toBeChecked();
  await expect(
    page.getByRole('button', { name: 'Expand tokenizer-compat' }),
  ).toHaveCount(0);
  await actions.getByRole('button', { name: 'Download selected' }).click();
  await expect
    .poll(
      () => fixture.writes.find((w) => w.path === '/api/downloads/files')?.body,
    )
    .toMatchObject({ selected: [name] });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(360);
});

test('auxiliary roles in Discover are distinct and a detached MTP remains downloadable', async ({
  page,
}) => {
  await page.goto('/#/models/repo/fixture/folders?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  await table.getByRole('button', { name: 'Expand mtp', exact: true }).click();
  await table
    .getByRole('button', { name: 'Expand tokenizer-compat', exact: true })
    .click();
  const observed = await table
    .locator('[data-file-role]')
    .evaluateAll((elements) =>
      Object.fromEntries(
        elements.map((element) => [
          element.textContent,
          getComputedStyle(element).backgroundColor,
        ]),
      ),
    );
  const roles = [
    'Other',
    'Documentation',
    'Tokenizer',
    'Configuration',
    'Draft head',
  ];
  const fills = roles.map((r) => observed[r]);
  expect(fills.every(Boolean)).toBe(true);
  expect(new Set(fills).size).toBe(roles.length);
  await expect(
    table.getByRole('button', { name: 'Download mtp/mtp-fixture-Q8_0.gguf' }),
  ).toBeVisible();
});

test('repository selection actions remain visible when scrolling a long file list', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1200, height: 740 });
  await page.goto('/#/models/repo/fixture/long-folders?revision=main');
  await page
    .getByRole('checkbox', { name: 'Select config.json', exact: true })
    .click();
  const bar = page.getByRole('group', { name: 'Selected file actions' });
  await expect(bar).toBeVisible();
  await page.mouse.move(800, 620);
  await page.mouse.wheel(0, 830);
  await expect
    .poll(async () => (await bar.boundingBox())?.y)
    .toBeGreaterThanOrEqual(0);
  await expect.poll(async () => (await bar.boundingBox())?.y).toBeLessThan(155);
  await expect(
    bar.getByRole('button', { name: 'Clear selection' }),
  ).toBeVisible();
});

test('confirmed identical model files share a local check without hiding either repository path', async ({
  page,
  fixture,
}) => {
  await page.goto('/#/models/repo/fixture/matching-downloads?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  const root = table.getByRole('row').filter({ hasText: 'mtp-fixture.gguf' });
  const direct = table
    .getByRole('row')
    .filter({ hasText: 'mtp-fixture-Q8_0.gguf' });
  const other = table
    .getByRole('row')
    .filter({ hasText: 'mtp-different.gguf' });
  await table.getByRole('button', { name: 'Expand MTP', exact: true }).click();
  await expect(
    root.getByText('Available locally', { exact: true }),
  ).toHaveCount(1);
  await expect(direct.getByText('Downloaded', { exact: true })).toHaveCount(1);
  await expect(other.getByText(/^(Available locally|Downloaded)$/)).toHaveCount(
    0,
  );
  await pickFileOption(page, 'Local status', 'Downloaded');
  await expect(root).toBeVisible();
  await expect(direct).toBeVisible();
  await expect(other).toHaveCount(0);
  await root
    .getByRole('button', { name: 'Download mtp-fixture.gguf', exact: true })
    .click();
  await expect
    .poll(
      () => fixture.writes.find((w) => w.path === '/api/downloads/files')?.body,
    )
    .toMatchObject({ selected: ['mtp-fixture.gguf'] });
});

test('model weight quant cells show actionable memory estimates without rating projectors', async ({
  page,
}) => {
  await page.goto('/#/models/repo/fixture/fit-estimates?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  const forFile = (file: string) =>
    table.getByRole('row').filter({ hasText: file });
  await expect(
    forFile('fixture-Q4_0.gguf').getByTitle(/^Likely GPU fit/),
  ).toBeVisible();
  await expect(
    forFile('fixture-Q6_K.gguf').getByTitle(/^Likely partial offload/),
  ).toBeVisible();
  await expect(
    forFile('fixture-Q8_0.gguf').getByTitle(/^Unlikely to fit/),
  ).toBeVisible();
  await expect(
    forFile('mmproj-F16.gguf').getByTitle(/(GPU fit|offload|fit)/),
  ).toHaveCount(0);
  await expect(
    forFile('fixture-Q8_0.gguf').getByRole('button', {
      name: 'Download fixture-Q8_0.gguf',
    }),
  ).toBeEnabled();
});

test('DFlash has no standalone fit badge and weight fit survives a telemetry gap', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/models/repo/fixture/fit-estimates?revision=main');
  const table = page.getByRole('table', { name: 'Repository files' });
  const forFile = (name: string) =>
    table
      .getByRole('row')
      .filter({ has: page.getByText(name, { exact: true }) });
  const draft = forFile('dflash-fixture-Q8_0.gguf');
  await expect(draft.getByText('Draft model', { exact: true })).toBeVisible();
  await expect(draft.getByTitle(/(GPU fit|offload|fit)/)).toHaveCount(0);
  const model = forFile('fixture-Q4_0.gguf');
  await expect(model.getByTitle(/^Likely GPU fit/)).toBeVisible();

  const legend = page.getByLabel('Model fit estimates');
  await expect(page.getByRole('button', { name: 'How to choose' })).toHaveCount(
    0,
  );
  await expect(legend.getByText('Estimated fit', { exact: true })).toHaveCount(
    0,
  );
  await expect(legend.getByText(/Uses one GPU/)).toHaveCount(0);
  await expect(legend.locator('time')).toHaveCount(0);
  await expect(legend.getByText(/Updated .*ago/)).toHaveCount(0);
  for (const label of [
    'Likely GPU fit',
    'Likely partial offload',
    'Unlikely to fit',
  ]) {
    const rowBadge = table.getByTitle(new RegExp('^' + label)).first();
    const legendBadge = legend.getByTitle(label, { exact: true });
    await expect(legendBadge).toHaveClass(
      (await rowBadge.getAttribute('class'))!,
    );
  }
  const saved = fixture.host;
  fixture.host = { ...saved, ts: saved.ts + 0.1, stale: true, gpus: [] };
  await page.waitForResponse(
    async (response) =>
      response.url().endsWith('/api/status') &&
      (await response.json()).host?.stale,
  );
  await expect(model.getByTitle(/^Likely GPU fit/)).toBeVisible();

  fixture.host = {
    ...saved,
    ts: Date.now() / 1000,
    stale: false,
    gpus: saved.gpus.map((gpu) => ({ ...gpu, free_mib: 6000 })),
  };
  await expect(model.getByTitle(/^Likely partial offload/)).toBeVisible();
});

test('loads the model card from the same immutable revision as the files', async ({
  page,
}) => {
  // The public card/manifest are separate requests, so a moving branch would
  // otherwise permit viewing a different model card than the downloaded files.
  const repo = 'unsloth/Qwen3-VL-4B-Instruct-GGUF';
  const revision = '00c00da0690c4b14b5539b02c4ea5d7c9102b35e';
  const readmeRevisions: Array<string | null> = [];
  await page.route('**/api/downloads/manifest', (route) =>
    route.fulfill({ json: { repo, revision, files: [], groups: [] } }),
  );
  await page.route('**/api/catalog/hf/readme?*', (route) => {
    const requested = new URL(route.request().url()).searchParams.get(
      'revision',
    );
    readmeRevisions.push(requested);
    return route.fulfill({
      json: {
        repo,
        revision: requested,
        content:
          requested === revision ? '# Pinned model card' : '# Moved branch',
      },
    });
  });
  await page.goto('/#/models/repo/' + repo);
  await page.getByRole('button', { name: 'About', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Pinned model card' }),
  ).toBeVisible();
  expect(readmeRevisions).toEqual([revision]);
});

test('repository header keeps colored stats and both actions on one row', async ({
  page,
  context,
  fixture,
}) => {
  const repo = 'fixture/very-long-vision-model-8B-Instruct-GGUF';
  const revision = 'a'.repeat(40);
  fixture.gatedRepository = 'manual';
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: undefined });
  });
  await page.goto(`/#/models/repo/${repo}?revision=${revision}&view=about`);
  const hero = page.locator('.repository-hero');
  const copy = hero.getByRole('button', { name: 'Copy', exact: true });
  const hub = hero.getByRole('link', { name: 'HuggingFace' });
  await expect(hero.getByText('Image-Text-to-Text')).toBeVisible();
  await expect(hero.getByText('Sign-in required')).toBeVisible();
  await expect(hero).not.toContainText('Revision');
  await expect(hub).toHaveAttribute('href', 'https://huggingface.co/' + repo);
  const icons = hero.locator('[data-metric] > svg');
  await expect(icons).toHaveCount(3);
  await expect(copy.getByText('Copy')).toBeVisible();
  await expect(copy.locator('svg')).toHaveClass(/lucide-copy/);
  await expect(hub.getByText('HuggingFace')).toBeVisible();
  const rest = await icons.evaluateAll((items) =>
    items.map((icon) => getComputedStyle(icon).color),
  );
  expect(new Set(rest).size).toBe(3);
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(copy.getByText('Copy')).toBeHidden();
    await expect(hub.getByText('HuggingFace')).toBeHidden();
    const stats = await hero.locator('.discover-result-metrics').boundingBox();
    const action = await copy.boundingBox();
    expect(action!.height).toBe(28);
    expect((await hub.boundingBox())!.height).toBe(28);
    expect(stats!.x + stats!.width).toBeLessThan(action!.x);
    expect(stats!.y).toBeLessThan(action!.y + action!.height);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
  }
  await copy.focus();
  expect(
    await icons.evaluateAll((items) =>
      items.map((icon) => getComputedStyle(icon).color),
    ),
  ).toEqual(rest);
  await copy.click();
  await expect(hero.getByRole('status')).toHaveText('Link copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    `menagerie://open/models/repo/${repo}?revision=${revision}&view=about`,
  );
});

test('repository Share hands the pinned link to the system share API', async ({
  page,
}) => {
  const revision = 'b'.repeat(40);
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => true },
      share: {
        value: async (data: ShareData) =>
          document.body.setAttribute('data-shared-text', data.text || ''),
      },
    });
  });
  await page.goto(`/#/models/repo/${REPO}?revision=${revision}&view=about`);
  const share = page.getByRole('button', { name: 'Share', exact: true });
  await expect(share.locator('svg')).toHaveClass(/lucide-share-2/);
  await share.click();
  await expect(page.locator('body')).toHaveAttribute(
    'data-shared-text',
    `menagerie://open/models/repo/${REPO}?revision=${revision}&view=about`,
  );
});

test('repository uses Copy when the share API declines the link', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => false },
      share: {
        value: async () => {
          throw new Error('Share should not be called');
        },
      },
    });
  });
  await page.goto(`/#/models/repo/${REPO}?view=about`);
  await expect(
    page.getByRole('button', { name: 'Copy', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Share', exact: true }),
  ).toHaveCount(0);
});
