import { expect, test } from './fixtures';

for (const width of [1440, 375]) {
  test(`preview, save and reset a deployment appearance at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: width === 375 ? 680 : 1000 });
    await page.goto('/#/deployments/ready/configuration');
    const heading = page.getByRole('heading', {
      name: 'Example ready',
      exact: true,
    });
    const trigger = page.getByRole('button', { name: 'Edit appearance' });
    const dialog = page.getByRole('dialog', { name: 'Appearance' });
    const icons = dialog.getByRole('group', { name: 'Icon', exact: true });
    const colors = dialog.getByRole('group', { name: 'Color', exact: true });
    const save = dialog.getByRole('button', { name: 'Save appearance' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(dialog).toHaveAttribute(
      'data-swipe-direction',
      width === 375 ? 'down' : 'right',
    );
    await expect(icons.getByRole('button')).toHaveCount(12);
    const swatches = colors.getByRole('button');
    await expect(swatches).toHaveCount(14);
    expect(
      await swatches.evaluateAll((buttons) => {
        const rows = new Map<number, (string | null)[]>();
        for (const button of buttons) {
          const y = button.getBoundingClientRect().y;
          rows.set(y, [
            ...(rows.get(y) ?? []),
            button.getAttribute('aria-label'),
          ]);
        }
        return [...rows.values()];
      }),
    ).toEqual([
      ['White', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple'],
      [
        'Dark gray',
        'Dark red',
        'Dark orange',
        'Dark yellow',
        'Dark green',
        'Dark blue',
        'Dark purple',
      ],
    ]);
    await expect(icons.getByRole('button', { name: 'Terminal' })).toHaveText(
      '',
    );
    const grid = await icons.getByRole('button').evaluateAll((buttons) => {
      const rows = new Map<number, number>();
      for (const b of buttons) {
        const y = b.getBoundingClientRect().y;
        rows.set(y, 1 + (rows.get(y) || 0));
      }
      return [...rows.values()];
    });
    expect(grid).toEqual([4, 4, 4]);
    const defaultIcon = icons.getByRole('button', { name: 'Deployment' });
    const white = colors.getByRole('button', { name: 'White' });
    await expect(defaultIcon).toHaveAttribute('aria-pressed', 'true');
    await expect(white).toHaveAttribute('aria-pressed', 'true');
    await expect(save).toBeDisabled();
    await expect(white).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(white).toHaveCSS('border-top-color', 'rgb(0, 0, 0)');
    await expect(white.locator('svg')).toHaveCSS('color', 'rgb(0, 0, 0)');
    const darkPurple = colors.getByRole('button', { name: 'Dark purple' });
    await darkPurple.click();
    await expect(darkPurple).toHaveCSS('background-color', 'rgb(117, 66, 163)');
    await expect(darkPurple).toHaveCSS(
      'border-top-color',
      'rgb(255, 255, 255)',
    );
    await expect(darkPurple.locator('svg')).toHaveCSS(
      'color',
      'rgb(255, 255, 255)',
    );
    await expect(white.locator('svg')).toHaveCount(0);
    await expect(
      dialog.locator(
        '[data-deployment-icon="deployment"][data-deployment-icon-color="dark-purple"]',
      ),
    ).toHaveCSS('filter', 'none');
    await expect(
      dialog.locator(
        '[data-deployment-icon="deployment"][data-deployment-icon-color="dark-purple"]',
      ),
    ).toBeVisible();
    const terminal = icons.getByRole('button', { name: 'Terminal' });
    await terminal.focus();
    await page.keyboard.press('Space');
    await expect(terminal).toHaveAttribute('aria-pressed', 'true');
    await expect(
      dialog.locator(
        '[data-deployment-icon="code"][data-deployment-icon-color="dark-purple"]',
      ),
    ).toBeVisible();
    await expect(heading.locator('[data-deployment-icon]')).toHaveCount(0);
    await save.click();
    await expect(dialog).not.toBeVisible();
    await expect(
      heading.locator('[data-deployment-icon-color="dark-purple"]'),
    ).toBeVisible();
    await page.reload();
    await expect(
      heading.locator('[data-deployment-icon-color="dark-purple"]'),
    ).toBeVisible();
    await trigger.click();
    await dialog.getByRole('button', { name: 'Use default' }).click();
    await expect(defaultIcon).toHaveAttribute('aria-pressed', 'true');
    await expect(white).toHaveAttribute('aria-pressed', 'true');
    await save.click();
    await expect(heading.locator('[data-deployment-icon]')).toHaveCount(0);
    expect(
      fixture.writes.filter(({ path }) => path.endsWith('/appearance')),
    ).toEqual([
      {
        path: '/api/deployments/ready/appearance',
        body: { icon: 'code', icon_color: 'dark-purple', revision: 0 },
      },
      {
        path: '/api/deployments/ready/appearance',
        body: { icon: null, icon_color: null, revision: 1 },
      },
    ]);
  });
}
