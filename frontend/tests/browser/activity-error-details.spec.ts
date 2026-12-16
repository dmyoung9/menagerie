import { expect, test } from './fixtures';

for (const width of [360, 1440]) {
  test(`long event diagnostics use a readable sheet at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    const summary = 'Runtime exited (exit status unavailable)';
    const flags = 'synthetic worker note: --model ' + 'fixture/'.repeat(60);
    const reason = [summary, '--context 4096', flags].join('\n');
    const event = {
      kind: 'state',
      deployment_id: 'ready',
      seq: 900,
      ts: Date.now() / 1000,
      data: { name: 'Example ready', from: 'READY', to: 'FAILED', reason },
    };
    await page.route('**/api/events/stream?*', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: `event: operation\ndata: ${JSON.stringify(event)}\n\n`,
      }),
    );
    await page.goto('/#/events');
    const card = page.locator('[data-event-row]').filter({ hasText: summary });
    await expect(
      card.getByRole('heading', { name: 'Runtime exited · Example ready' }),
    ).toBeVisible();
    await expect(card.getByText(summary, { exact: true })).toBeVisible();
    await expect(card.getByText('--context 4096')).toHaveCount(0);
    await card.getByRole('button', { name: 'Error details' }).click();
    const sheet = page.getByRole('dialog', { name: 'Error details' });
    await expect(
      sheet.getByRole('button', { name: 'Copy diagnostics' }),
    ).toBeVisible();
    await expect(sheet.locator('pre')).toHaveAttribute('data-wrap', 'true');
    expect(await sheet.locator('pre').textContent()).toBe(reason);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.keyboard.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(
      card.getByRole('button', { name: 'Error details' }),
    ).toBeFocused();
  });
}
