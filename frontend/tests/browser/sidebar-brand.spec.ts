import { expect, test } from './fixtures';

for (const { label, width, icon } of [
  { label: 'desktop sidebar', width: 1440, icon: 32 },
  { label: 'mobile header', width: 390, icon: 24 },
]) {
  test(`${label} shows the transparent favicon-style gateway`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto('/#/overview');
    const mark = page
      .getByRole('link', { name: 'menagerie', exact: true })
      .locator('img');
    await expect(mark).toBeVisible();
    await expect(mark).toHaveCSS('width', `${icon}px`);
    const svg = await mark.evaluate(async (image: HTMLImageElement) => {
      const response = await fetch(image.currentSrc);
      const svg = new DOMParser().parseFromString(
        await response.text(),
        'image/svg+xml',
      );
      const faviconUrl =
        document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href;
      const favicon = new DOMParser().parseFromString(
        await (await fetch(faviconUrl)).text(),
        'image/svg+xml',
      );
      return {
        matchesFavicon:
          svg.querySelector('path')?.getAttribute('d') ===
          favicon.querySelector('path')?.getAttribute('d'),
        bounds: svg.documentElement.getAttribute('viewBox'),
        hasBackdrop: Boolean(svg.querySelector('rect')),
      };
    });
    expect(svg).toEqual({
      bounds: '0 0 16 16',
      hasBackdrop: false,
      matchesFavicon: true,
    });
  });
}
