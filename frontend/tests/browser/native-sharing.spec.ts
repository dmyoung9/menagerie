import { test, expect } from './fixtures';
import { decodeShare } from '../../src/share-links';

const repo = 'example-labs/Sparrow-GGUF';
const revision = 'a'.repeat(40);
const portableModel =
  'https://dmyoung9.github.io/menagerie/#m/' + repo + '/' + revision;

test('shares complete model links on a narrow screen and cancel leaves the clipboard alone', async ({
  page,
  fixture,
  context,
}) => {
  await page.setViewportSize({ width: 390, height: 840 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    const shares: ShareData[] = [];
    Object.defineProperty(window, 'recordedShares', { value: shares });
    Object.defineProperties(navigator, {
      canShare: {
        value: (data: ShareData) => !data.url?.startsWith('menagerie:'),
      },
      share: {
        value: async (data: ShareData) => {
          shares.push(data);
          throw new DOMException('Canceled', 'AbortError');
        },
      },
    });
  });
  Object.assign(fixture.registry.models[0], {
    repo,
    source_revision: revision,
  });
  await page.goto('/#/models/installed/model');
  await page.evaluate(() => navigator.clipboard.writeText('unchanged'));
  await expect(
    page.getByRole('button', { name: 'Copy', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  expect(
    await page.evaluate(() => Reflect.get(window, 'recordedShares')),
  ).toEqual([{ url: portableModel }]);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'unchanged',
  );
  await expect(
    page.getByRole('button', { name: 'Share', exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/models\/installed\/model/);
});

test('offers both deployment actions and copies the same payload if sharing fails', async ({
  page,
  fixture,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => true },
      share: {
        value: async (data: ShareData) => {
          Reflect.set(window, 'recordedShare', data);
          throw new DOMException('Sharing blocked', 'NotAllowedError');
        },
      },
    });
  });
  Object.assign(fixture.registry.models[0], {
    repo,
    source_revision: revision,
    sha256: 'b'.repeat(64),
  });
  Object.assign(fixture.registry.runtimes[0].capabilities!, {
    sha256: 'c'.repeat(64),
    formats: ['gguf'],
  });
  fixture.registry.runtimes[0].trust = true;
  await page.goto('/#/deployments/idle');
  const share = page.getByRole('button', { name: 'Share deployment link' });
  const copy = page.getByRole('button', { name: 'Copy deployment link' });
  await expect(share).toBeVisible();
  await expect(copy).toBeVisible();
  await share.click();
  await expect(copy).toBeVisible();
  await expect(share).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .not.toBe('');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(
    await page.evaluate(() => Reflect.get(window, 'recordedShare')),
  ).toEqual({ url: copied });
  const parsed = decodeShare(copied.split('#d/')[1]);
  expect(parsed?.model.repo).toBe(repo);
  expect(parsed?.sender).toBeUndefined();
});

test('offers Copy when native share cannot handle the link and allows manual copying', async ({
  page,
  fixture,
}) => {
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => false },
      share: { value: async () => Reflect.set(window, 'shareCalled', true) },
      clipboard: {
        value: {
          writeText: async () => {
            throw new DOMException('Denied', 'NotAllowedError');
          },
        },
      },
    });
  });
  Object.assign(fixture.registry.models[0], {
    repo,
    source_revision: revision,
  });
  await page.goto('/#/models/installed/model');
  await expect(
    page.getByRole('button', { name: 'Share', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'Select and copy Menagerie link' }),
  ).toHaveValue(portableModel);
  expect(
    await page.evaluate(() => Reflect.get(window, 'shareCalled')),
  ).toBeUndefined();
});
