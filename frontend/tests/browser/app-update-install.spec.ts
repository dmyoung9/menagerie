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

test('managed update must be staged deliberately, can be cancelled and gives a separate apply command', async ({
  page,
}) => {
  let state: 'idle' | 'downloading' | 'cancelled' | 'ready' = 'idle';
  let stages = 0;
  let cancels = 0;
  const snapshot = () => ({
    state,
    version: state === 'idle' ? null : version,
    bytes_received: state === 'ready' ? 2048 : 1024,
    bytes_total: 2048,
    message: null,
  });
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({ json: offer }),
  );
  await page.route('**/api/app-updates/install', (route) =>
    route.fulfill({ json: snapshot() }),
  );
  await page.route('**/api/app-updates/install/stage', (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ version });
    stages++;
    state = stages === 1 ? 'downloading' : 'ready';
    return route.fulfill({ json: snapshot() });
  });
  await page.route('**/api/app-updates/install/cancel', (route) => {
    cancels++;
    state = 'cancelled';
    return route.fulfill({ json: snapshot() });
  });
  await page.goto('/#/settings/updates');
  const stage = page.getByRole('button', { name: 'Stage 4.0.0', exact: true });
  await expect(stage).toBeEnabled();
  expect(stages).toBe(0);
  await stage.click();
  await expect(
    page.getByRole('progressbar', { name: 'Update staging progress' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Cancel staging' }).click();
  expect(cancels).toBe(1);
  await stage.click();
  await expect(page.getByText('4.0.0 is ready to apply')).toBeVisible();
  await expect(
    page.getByText('menagerie app-update apply --version 4.0.0 --confirm'),
  ).toBeVisible();
  await expect(stage).toHaveCount(0);
  expect(stages).toBe(2);
});

test('Windows opens the official release without offering in-app staging', async ({
  page,
}) => {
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
  await page.goto('/#/settings/updates');
  await expect(
    page.getByRole('link', { name: 'Open official release' }),
  ).toHaveAttribute('href', release);
  await expect(page.getByRole('button', { name: 'Stage 4.0.0' })).toHaveCount(
    0,
  );
});
