import { expect, test } from './fixtures';

for (const width of [1440, 375]) {
  test(`choose and reset a deployment icon by keyboard at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/#/deployments/ready/configuration');
    const heading = page.getByRole('heading', {
      name: 'Example ready',
      exact: true,
    });
    const picker = () =>
      page.locator('summary').filter({ hasText: 'Deployment icon' });
    const icon = () => heading.locator('[data-deployment-icon]');
    await expect(heading).toBeVisible();
    await expect(icon()).toHaveCount(0);
    await picker().focus();
    await page.keyboard.press('Enter');
    const choices = page.getByRole('group', { name: 'Choose deployment icon' });
    const defaultIcon = choices.getByRole('button', { name: 'Default' });
    const code = choices.getByRole('button', { name: 'Code', exact: true });
    await expect(defaultIcon).toHaveAttribute('aria-pressed', 'true');
    await defaultIcon.focus();
    await page.keyboard.press('Tab');
    await expect(code).toBeFocused();
    await page.keyboard.press('Space');
    await expect(code).toHaveAttribute('aria-pressed', 'true');
    await expect(icon()).toHaveAttribute('data-deployment-icon', 'code');
    await page.reload();
    await expect(icon()).toHaveAttribute('data-deployment-icon', 'code');
    await page
      .getByRole('link', { name: 'Deployments', exact: true })
      .last()
      .click();
    const deploymentLink = page.getByRole('link', {
      name: 'Example ready',
      exact: true,
    });
    await expect(
      deploymentLink.locator('[data-deployment-icon]'),
    ).toHaveAttribute('data-deployment-icon', 'code');
    await page.goto('/#/deployments/ready/configuration');
    await picker().click();
    await defaultIcon.click();
    await expect(icon()).toHaveCount(0);
    await expect(defaultIcon).toHaveAttribute('aria-pressed', 'true');
    expect(
      fixture.writes.filter(({ path }) => !path.endsWith('/preview')),
    ).toEqual([
      {
        path: '/api/deployments/ready/appearance',
        body: { icon: 'code', revision: 0 },
      },
      {
        path: '/api/deployments/ready/appearance',
        body: { icon: null, revision: 1 },
      },
    ]);
  });
}
