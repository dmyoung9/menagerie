import { expect, test } from './fixtures';
import type { AppUpdateSnapshot } from '@/types';

const version = '4.0.0';
const release = 'https://github.com/dmyoung9/menagerie/releases/tag/v4.0.0';
const offer: AppUpdateSnapshot = {
  installed: {
    version: '3.5.0',
    method: 'managed-linux',
    platform: 'linux-x64',
    scope: 'local',
  },
  channel: 'stable',
  background: false,
  checking: false,
  status: 'update_available',
  can_update: true,
  last_success_at: 12345,
  last_attempt_at: 12345,
  retry_at: null,
  latest: {
    version,
    prerelease: false,
    release_url: release,
    asset: {
      name: 'menagerie-4.0.0-linux.tar.gz',
      url: 'https://github.com/dmyoung9/menagerie/releases/download/v4.0.0/menagerie-4.0.0-linux.tar.gz',
      size: 2048,
      digest: null,
    },
    image_ref: null,
  },
  error: null,
};

test('managed update uses one action and can be cancelled before restart', async ({
  page,
}) => {
  let state: 'idle' | 'downloading' | 'cancelled' | 'complete' = 'idle';
  let stages = 0;
  let cancels = 0;
  const snapshot = () => ({
    state,
    version: state === 'idle' ? null : version,
    bytes_received: state === 'complete' ? 2048 : 1024,
    bytes_total: 2048,
    message: null,
  });
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({ json: offer }),
  );
  await page.route(/\/api\/app-updates\/install$/, (route) =>
    route.fulfill({ json: snapshot() }),
  );
  await page.route('**/api/app-updates/install/start', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ version });
    stages++;
    state = stages === 1 ? 'downloading' : 'complete';
    return route.fulfill({ json: snapshot() });
  });
  await page.route('**/api/app-updates/install/cancel', (route) => {
    cancels++;
    state = 'cancelled';
    return route.fulfill({ json: snapshot() });
  });
  await page.goto('/#/settings/updates');
  const stage = page.getByRole('button', {
    name: 'Update to 4.0.0',
    exact: true,
  });
  await expect(stage).toBeEnabled();
  expect(stages).toBe(0);
  await stage.click();
  await expect(
    page.getByRole('progressbar', { name: 'Update progress' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Cancel update' }).click();
  expect(cancels).toBe(1);
  await stage.click();
  await expect(page.getByText('Updated to 4.0.0')).toBeVisible();
  await expect(page.getByText(/menagerie app-update apply/)).toHaveCount(0);
  await expect(stage).toHaveCount(0);
  expect(stages).toBe(2);
});

test('unmanaged Windows opens the official release without offering in-app staging', async ({
  page,
}) => {
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({
      json: {
        ...offer,
        can_update: false,
        installed: {
          ...offer.installed,
          method: 'native-windows',
          platform: 'win-x64',
        },
      },
    }),
  );
  await page.goto('/#/settings/updates');
  await expect(
    page.getByRole('link', { name: 'Open official release' }),
  ).toHaveAttribute('href', release);
  await expect(
    page.getByRole('button', { name: 'Update to 4.0.0' }),
  ).toHaveCount(0);
});

test('managed Windows exposes the same one-click updater', async ({ page }) => {
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({
      json: {
        ...offer,
        installed: {
          ...offer.installed,
          method: 'native-windows',
          platform: 'win-x64',
        },
      },
    }),
  );
  await page.route('**/api/app-updates/install', (route) =>
    route.fulfill({
      json: {
        state: 'idle',
        version: null,
        bytes_received: 0,
        bytes_total: null,
        message: null,
      },
    }),
  );
  let attempts = 0;
  await page.route('**/api/app-updates/install/start', (route) => {
    expect(route.request().postDataJSON()).toEqual({ version });
    attempts++;
    return route.fulfill({
      json: {
        state: 'restarting',
        version,
        bytes_received: 2048,
        bytes_total: 2048,
        message: null,
      },
    });
  });
  await page.goto('/#/settings/updates');
  await page.getByRole('button', { name: 'Update to 4.0.0' }).click();
  expect(attempts).toBe(1);
  await expect(
    page.getByRole('link', { name: 'Open official release' }),
  ).toHaveCount(0);
});

test('the Updates page and sidebar clear the installed offer after reconnect without reload', async ({
  page,
  fixture,
}) => {
  const native = {
    ...offer,
    installed: {
      ...offer.installed,
      method: 'native-windows' as const,
      platform: 'windows-x86_64',
    },
  };
  fixture.appVersion = native.installed.version;
  fixture.appUpdate = 'update_available';
  fixture.appUpdateRelease = { version, prerelease: false };
  let started = false;
  let restartReads = 0;
  let updated = false;
  const snapshot = (state: string) => ({
    state,
    version: state === 'idle' ? null : version,
    bytes_received: 0,
    bytes_total: null,
    message: null,
  });
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({
      json: updated
        ? {
            ...native,
            installed: { ...native.installed, version },
            status: 'up_to_date',
          }
        : native,
    }),
  );
  await page.route('**/api/app-updates/install/start', (route) => {
    started = true;
    return route.fulfill({ json: snapshot('restarting') });
  });
  await page.route('**/api/app-updates/install', (route) => {
    if (!started) return route.fulfill({ json: snapshot('idle') });
    if (++restartReads === 1) return route.abort('connectionreset');
    updated = true;
    fixture.appVersion = version;
    fixture.appUpdate = 'up_to_date';
    fixture.appUpdateRelease = null;
    return route.fulfill({ json: snapshot('complete') });
  });

  await page.goto('/#/settings/updates');
  const tile = page.getByRole('link', {
    name: 'App updates · Update available · 4.0.0',
  });
  await expect(tile).toBeVisible();
  await page.getByRole('button', { name: 'Update to 4.0.0' }).click();
  await expect(page.getByText('Updated to 4.0.0')).toBeVisible();
  await expect(
    page
      .locator('main')
      .getByRole('status')
      .filter({ hasText: /^Up to date$/ }),
  ).toBeVisible();
  await expect(tile).toHaveCount(0);
  await expect(
    page.getByRole('status', { name: 'Data freshness' }),
  ).toContainText('Connected to server (4.0.0)');
  expect(restartReads).toBeGreaterThanOrEqual(2);
});
