import { pickOption } from './pick-option';
import { expect, test } from './fixtures';
import type { AppUpdateSnapshot } from '../../src/types';

const initial: AppUpdateSnapshot = {
  installed: {
    version: '3.5.0-beta2',
    platform: 'windows-x86_64',
    method: 'native-windows',
    scope: 'local',
  },
  channel: 'stable',
  background: true,
  status: 'not_checked',
  checking: false,
  last_success_at: null,
  last_attempt_at: null,
  retry_at: null,
  latest: null,
  error: null,
};

const available: AppUpdateSnapshot = {
  ...initial,
  status: 'update_available',
  channel: 'preview',
  last_attempt_at: 1700000000,
  last_success_at: 1700000000,
  latest: {
    version: '3.5.0-beta3',
    prerelease: true,
    release_url:
      'https://github.com/dmyoung9/menagerie/releases/tag/v3.5.0-beta3',
    asset: {
      name: 'menagerie-3.5.0-beta3-windows-x64-setup.exe',
      url: 'https://github.com/dmyoung9/menagerie/releases/download/v3.5.0-beta3/menagerie-3.5.0-beta3-windows-x64-setup.exe',
      size: 4096,
      digest: null,
    },
    image_ref: null,
  },
};

test('no update tile before a check, preferences persist, and manual checks do not install', async ({
  page,
}) => {
  let result = initial;
  let finishes!: () => void;
  let writeCount = 0;
  const releaseCheck = new Promise<void>((resolve) => {
    finishes = resolve;
  });
  await page.route('**/api/app-updates', async (route) => {
    if (result.checking) await releaseCheck;
    await route.fulfill({ json: result });
  });
  await page.route('**/api/app-updates/preferences', async (route) => {
    const { channel, background } = route.request().postDataJSON();
    expect(channel).toBe(writeCount === 0 ? 'stable' : 'preview');
    expect(background).toBe(false);
    result = { ...result, channel, background };
    writeCount++;
    await route.fulfill({ json: result });
  });
  await page.route('**/api/app-updates/check', async (route) => {
    expect(route.request().method()).toBe('POST');
    writeCount++;
    result = { ...result, checking: true };
    await route.fulfill({ json: result });
  });
  await page.goto('/#/overview');
  await expect(
    page.getByRole('status', { name: 'Data freshness' }),
  ).toContainText('Connected to server (2.0.0)');
  await expect(page.getByRole('link', { name: /^App updates ·/ })).toHaveCount(
    0,
  );
  await page.goto('/#/settings/updates');
  await expect(
    page.getByRole('heading', { name: 'App updates' }),
  ).toBeVisible();
  await expect(page.getByText('Windows desktop install')).toBeVisible();
  const automaticChecks = page.getByLabel('Check automatically');
  await expect(automaticChecks).toBeChecked();
  // The native checkbox is controlled by the last saved preferences.
  const savedPreferences = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/app-updates/preferences') &&
      response.request().method() === 'POST',
  );
  await automaticChecks.click();
  expect((await savedPreferences).ok()).toBe(true);
  await expect(automaticChecks).not.toBeChecked();
  await page.reload();
  await expect(automaticChecks).toBeVisible();
  await expect(automaticChecks).not.toBeChecked();
  await pickOption(
    page.getByRole('button', { name: 'Release channel', exact: true }),
    'preview',
  );
  await expect(
    page.getByRole('button', { name: 'Release channel', exact: true }),
  ).toHaveAttribute('data-value', 'preview');
  await page.getByRole('button', { name: 'Check now' }).click();
  await expect(page.getByText('Checking for updates…')).toBeVisible();
  expect(writeCount).toBe(3);
  result = { ...available, background: false };
  finishes();
  await expect(page.getByText('Latest compatible version')).toBeVisible();
  await expect(page.getByText('3.5.0-beta3', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Release notes' }),
  ).toHaveAttribute('href', available.latest!.release_url);
  await expect(
    page.getByRole('button', { name: /install update/i }),
  ).toHaveCount(0);
});

test('remote Update settings separate the server from this device and keep offline results', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({
      json: {
        ...available,
        installed: { ...initial.installed, scope: 'server' },
        status: 'check_failed',
        error: 'Could not check for releases.',
      },
    }),
  );
  await page.goto('/#/settings/updates');
  await expect(page.getByText('Connected server version')).toBeVisible();
  await expect(
    page.getByText(
      'This checks the server you opened, not the device you’re using.',
    ),
  ).toBeVisible();
  await expect(
    page.getByText(/Showing the last successful result/),
  ).toBeVisible();
  await expect(page.getByText('3.5.0-beta3', { exact: true })).toBeVisible();
  const layout = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));
  expect(layout.content).toBe(layout.width);
});

test('compatible release is visible from the Overview and mobile sidebar', async ({
  page,
  fixture,
}) => {
  fixture.appUpdate = 'update_available';
  fixture.appUpdateRelease = { version: '3.5.0-beta3', prerelease: true };
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({ json: available }),
  );
  await page.goto('/#/overview');

  const card = page.getByRole('region', { name: 'App update available' });
  await expect(
    card.getByRole('heading', { name: '3.5.0-beta3' }),
  ).toBeVisible();
  await expect(card.getByText('Preview', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('status', { name: 'Data freshness' }),
  ).toContainText('Connected to server (2.0.0)');
  await expect(
    page.getByRole('link', {
      name: 'App updates · Update available · 3.5.0-beta3',
    }),
  ).toBeVisible();
  await card.getByRole('link', { name: 'Review update' }).click();
  await expect(page).toHaveURL(/#\/settings\/updates$/);
  await expect(
    page.getByRole('heading', { name: 'App updates' }),
  ).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#/overview');
  await page
    .getByRole('button', { name: 'Toggle Sidebar' })
    .filter({ visible: true })
    .click();
  await page
    .getByRole('link', { name: 'App updates · Update available · 3.5.0-beta3' })
    .click();
  await expect(page).toHaveURL(/#\/settings\/updates$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Overview does not promote an incompatible release', async ({
  page,
  fixture,
}) => {
  fixture.appUpdate = 'unsupported';
  fixture.appUpdateRelease = null;
  await page.goto('/#/overview');
  await expect(page.getByRole('link', { name: /^App updates ·/ })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole('region', { name: 'App update available' }),
  ).toHaveCount(0);
});

test('a failed background check does not disable Check now', async ({
  page,
}) => {
  let result: AppUpdateSnapshot = {
    ...initial,
    status: 'check_failed',
    retry_at: Date.now() / 1000 + 3600,
    error: 'Menagerie couldn’t reach the release service.',
  };
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({ json: result }),
  );
  await page.route('**/api/app-updates/check', (route) => {
    result = available;
    return route.fulfill({ json: result });
  });
  await page.goto('/#/settings/updates');
  await expect(page.getByText(result.error!)).toBeVisible();
  const check = page.getByRole('button', { name: 'Check now' });
  await expect(check).toBeEnabled();
  await expect(page.getByText(/You can check again after/)).toHaveCount(0);
  await check.click();
  await expect(page.getByText('Latest compatible version')).toBeVisible();
});
