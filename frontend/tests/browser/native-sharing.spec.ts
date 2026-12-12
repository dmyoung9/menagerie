import { test, expect } from './fixtures';
import { decodeShare } from '../../src/share-links';

const repo = 'example-labs/Sparrow-GGUF';
const revision = 'a'.repeat(40);
const portableModel =
  'menagerie://open/models/repo/' +
  repo +
  '?revision=' +
  revision +
  '&view=about';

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
          if (data.text) throw new DOMException('Canceled', 'AbortError');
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
  await page.getByRole('button', { name: 'Share Hugging Face link' }).click();
  await page.getByRole('button', { name: 'Share Menagerie link' }).click();
  expect(
    await page.evaluate(() => Reflect.get(window, 'recordedShares')),
  ).toEqual([
    { url: 'https://huggingface.co/' + repo },
    { text: portableModel },
  ]);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'unchanged',
  );
  await expect(
    page.getByText('Sharing isn’t available here.', { exact: false }),
  ).toHaveCount(0);
  await expect(page).toHaveURL(/models\/installed\/model/);
});

test('shares the same deployment payload that Copy provides', async ({
  page,
  fixture,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    Object.defineProperties(navigator, {
      canShare: { value: () => true },
      share: {
        value: async (data: ShareData) =>
          Reflect.set(window, 'recordedShare', data),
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
  await page.getByRole('button', { name: 'Share deployment link' }).click();
  const shared = await page.evaluate(() =>
    Reflect.get(window, 'recordedShare'),
  );
  await page.getByRole('button', { name: 'Copy deployment link' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(shared).toEqual({ text: copied });
  expect(decodeShare(copied.split('deployment=')[1])?.sender).toBeUndefined();
});

test('keeps Copy available without web share and handles a blocked clipboard', async ({
  page,
  fixture,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { value: undefined });
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw new DOMException('Denied', 'NotAllowedError');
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
    page.getByRole('button', { name: 'Share Menagerie link' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy Menagerie link' }).click();
  await expect(
    page.getByRole('textbox', { name: 'Select and copy link' }),
  ).toHaveValue(portableModel);
});
