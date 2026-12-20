import { expect, test } from './fixtures';

test.beforeEach(async ({ page }) => {
  await page.route('**/api/app-updates', (route) =>
    route.fulfill({
      json: {
        installed: {
          version: '3.6.0-beta5',
          platform: 'linux-x86_64',
          method: 'managed-linux',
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
      },
    }),
  );
});

test('old update link opens System and confirms restart only after a new boot', async ({
  page,
}) => {
  let boot = 'boot-a';
  let submitted = 0;
  await page.route('**/api/system', (route) =>
    route.fulfill({ json: { restart_supported: true, boot_id: boot } }),
  );
  await page.route('**/api/system/restart', (route) => {
    submitted++;
    expect(route.request().postDataJSON()).toEqual({});
    return route.fulfill({ json: { state: 'draining', boot_id: boot } });
  });
  await page.route('**/api/system/logs', (route) =>
    route.fulfill({ json: { text: 'INFO server ready\n' } }),
  );
  await page.goto('/#/settings/updates');
  await expect(
    page.getByRole('heading', { name: 'Server restart' }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'View logs' }).click();
  await expect(
    page.getByText('INFO server ready', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Restart server', exact: true })
    .click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  expect(submitted).toBe(0);
  await dialog.getByRole('button', { name: 'Restart server' }).click();
  await expect(
    page.getByText('Restart requested.', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText('Server restarted.', { exact: true }),
  ).toHaveCount(0);
  boot = 'boot-b';
  await expect(
    page.getByText('Server restarted.', { exact: true }),
  ).toBeVisible();
  expect(submitted).toBe(1);
});

test('a rejected restart reports the conflict without claiming that it restarted', async ({
  page,
}) => {
  await page.route('**/api/system', (route) =>
    route.fulfill({ json: { restart_supported: true, boot_id: 'boot-a' } }),
  );
  await page.route('**/api/system/restart', (route) =>
    route.fulfill({
      status: 409,
      json: { detail: 'An update is already running.' },
    }),
  );
  await page.goto('/#/settings/system');
  await page
    .getByRole('button', { name: 'Restart server', exact: true })
    .click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Restart server' })
    .click();
  await expect(page.getByText('An update is already running.')).toBeVisible();
  await expect(
    page.getByText('Server restarted.', { exact: true }),
  ).toHaveCount(0);
});

test('unsupported launchers explain why System controls are disabled', async ({
  page,
}) => {
  await page.route('**/api/system', (route) =>
    route.fulfill({
      json: {
        restart_supported: false,
        logs_supported: false,
        boot_id: 'boot-a',
        restart_reason: 'This launcher does not support a graceful restart.',
      },
    }),
  );
  await page.goto('/#/settings/system');
  await expect(
    page.getByRole('button', { name: 'Restart server', exact: true }),
  ).toBeDisabled();
  await expect(page.getByRole('button', { name: 'View logs' })).toBeDisabled();
  await expect(
    page.getByText('This launcher does not support a graceful restart.'),
  ).toBeVisible();
});

test('a drain failure is reported if the server did not reboot', async ({
  page,
}) => {
  let issued = false;
  await page.route('**/api/system', (route) =>
    route.fulfill({
      json: {
        restart_supported: true,
        logs_supported: true,
        boot_id: 'boot-a',
        restart_state: issued ? 'failed' : 'idle',
        restart_error: issued ? 'Active work did not finish in time.' : null,
      },
    }),
  );
  await page.route('**/api/system/restart', (route) => {
    issued = true;
    return route.fulfill({ json: { state: 'draining', boot_id: 'boot-a' } });
  });
  await page.goto('/#/settings/system');
  await page
    .getByRole('button', { name: 'Restart server', exact: true })
    .click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Restart server' })
    .click();
  await expect(
    page.getByText('Active work did not finish in time.'),
  ).toBeVisible();
  await expect(
    page.getByText('Server restarted.', { exact: true }),
  ).toHaveCount(0);
});
