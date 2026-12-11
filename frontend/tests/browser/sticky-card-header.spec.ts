import { test, expect } from './fixtures';

for (const width of [390, 1440]) {
  test(`settings heading stays opaque and inset while scrolling at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 690 });
    await page.goto('/#/deployments/idle/configuration');
    const card = page.locator('[data-settings-section="memory"]');
    const header = card.locator('[data-slot="card-header"]');
    await expect(header).toBeVisible();

    const surface = await header.evaluate((el) => {
      const content = el.nextElementSibling as HTMLElement;
      content.style.minHeight = '680px';
      window.scrollBy(0, el.getBoundingClientRect().top + 150);
      const style = getComputedStyle(el);
      return {
        position: style.position,
        background: style.backgroundColor,
        cardBackground: getComputedStyle(el.parentElement!).backgroundColor,
        borderWidth: style.borderBottomWidth,
      };
    });
    expect(surface.position).toBe('sticky');
    expect(surface.background).not.toBe('rgba(0, 0, 0, 0)');
    expect(surface.background).toBe(surface.cardBackground);
    expect(surface.borderWidth).toBe('1px');
    await expect
      .poll(async () => Math.round((await header.boundingBox())!.y))
      .toBe(8);
  });
}
