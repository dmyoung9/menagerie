import { test, expect } from './fixtures';

for (const width of [1440, 320]) {
  test(`Enabled/Disabled model tabs preserve detail/back/reload at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/#/deployments');
    const pool = fixture.sets[0];
    fixture.registry.deployments.find(
      (d) => d.id === 'ready',
    )!.runtime_observation = {
      residency: 'resident',
      source: 'fixture',
    };
    // Tabs follow each model's enabled setting, not whether it is resident.
    await expect(
      page.getByRole('button', { name: 'Enabled (2)', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Disabled (1)', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Disabled (1)', exact: true })
      .click();
    const inactiveRow = page.getByRole('row').filter({
      has: page.getByRole('link', { name: 'Example inactive', exact: true }),
    });
    await expect(inactiveRow.getByRole('cell').nth(1)).toHaveText('Disabled');
    await page
      .getByRole('button', { name: 'Enabled (2)', exact: true })
      .click();
    await expect(
      page
        .getByRole('row')
        .filter({
          has: page.getByRole('link', { name: 'Example ready', exact: true }),
        })
        .getByRole('cell')
        .nth(2),
    ).toHaveText('Loaded');

    // Detail, back and reload keep the member's row.
    await page
      .getByRole('link', { name: 'Example ready', exact: true })
      .click();
    await expect(page).toHaveURL(/#\/deployments\/ready$/);
    await expect(
      page.getByRole('heading', { name: 'Example ready', exact: true }),
    ).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole('link', { name: 'Example ready', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole('link', { name: 'Example ready', exact: true }),
    ).toBeVisible();

    // Pool availability does not silently change members' own enablement.
    pool.enabled = false;
    await page.reload();
    await page.goto('/#/deployments');
    await expect(
      page.getByRole('link', { name: 'Example inactive', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Enabled (2)', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Disabled (1)', exact: true }),
    ).toBeVisible();
    await page
      .getByRole('button', { name: 'Disabled (1)', exact: true })
      .click();
    await expect(page).toHaveURL(/#\/deployments\/disabled$/);
    await expect(
      page.getByRole('link', { name: 'Example inactive', exact: true }),
    ).toBeVisible();

    await page.goto('/#/deployments/missing');
    await expect(
      page.getByText('Deployment not found', { exact: true }),
    ).toBeVisible();
  });
}
