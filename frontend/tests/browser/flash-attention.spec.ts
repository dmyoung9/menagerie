import { openPicker, pickOption } from './pick-option';
import AxeBuilder from '@axe-core/playwright';
import { test, expect, openCard, openIdentity } from './fixtures';
import { deploymentDraft } from '../../src/contracts';

for (const width of [1440, 576, 320]) {
  test(`attention and cache share one disclosure without seeding defaults at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
      'flash-attn': {
        type: 'enum',
        choices: ['auto', 'on', 'off'],
        default: 'auto',
        label: 'Flash attention',
      },
      'cache-type-v': {
        type: 'enum',
        choices: ['f16', 'q8_0'],
        default: 'f16',
        label: 'V cache',
      },
    });
    await page.goto('/#/deployments/idle/configuration');
    const attention = page.getByRole('button', {
      name: 'Flash attention',
      exact: true,
    });
    await expect(attention).toBeHidden();
    await openCard(page, 'memory');
    await expect(attention).toHaveAttribute('data-value', '');
    await expect(
      page.getByRole('button', { name: 'Discard', exact: true }),
    ).toBeDisabled();
    for (const value of ['on', 'off', 'auto']) {
      await pickOption(attention, value);
      await expect(attention).toHaveAttribute('data-value', value);
    }
    await attention.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`attention-${width}.png`),
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
    await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
    await expect
      .poll(
        () =>
          fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
      )
      .toBe(2);
    const saved = deploymentDraft(
      fixture.writes.find((w) => w.path === '/api/model-setups?expected=1')!
        .body,
    );
    expect(saved.config['flash-attn']).toBe('auto');
    expect(saved.config).not.toHaveProperty('cache-type-v');
  });
}

for (const selected of ['auto', 'on', 'off']) {
  test(`saved attention ${selected} is counted while closed and survives discard`, async ({
    page,
    fixture,
  }) => {
    fixture.registry.runtimes[0].capabilities!.schema!['flash-attn'] = {
      type: 'enum',
      choices: ['auto', 'on', 'off'],
      label: 'Flash attention',
    };
    fixture.registry.deployments.find(
      (d) => d.id === 'idle',
    )!.profile_snapshot!.config['flash-attn'] = selected;
    await page.goto('/#/deployments/idle/configuration');
    await expect(
      page.locator('[data-settings-section="memory"] [data-card-advanced]'),
    ).toHaveAttribute('data-overrides', '1');
    await openCard(page, 'memory');
    const attention = page.getByLabel('Flash attention', { exact: true });
    await expect(attention).toHaveAttribute('data-value', selected);
    await pickOption(attention, selected === 'on' ? 'auto' : 'on');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await openCard(page, 'memory');
    await expect(attention).toHaveAttribute('data-value', selected);
    await openIdentity(page);
    await page.getByLabel('Display name', { exact: true }).fill('Renamed');
    await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
    await page
      .getByRole('button', {
        name: 'Rename and update API model ID',
        exact: true,
      })
      .click();
    await expect
      .poll(
        () =>
          fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
      )
      .toBe(2);
    expect(
      fixture.registry.deployments.find((d) => d.id === 'idle')
        ?.profile_snapshot!.config['flash-attn'],
    ).toBe(selected);
  });
}

test('quantized V cache and attention Off stay mutually exclusive; loaded controls allow staged editing', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
    'flash-attn': {
      type: 'enum',
      choices: ['auto', 'on', 'off'],
      label: 'Flash attention',
    },
    'cache-type-v': {
      type: 'enum',
      choices: ['f16', 'q8_0'],
      default: 'q8_0',
      label: 'V cache',
    },
  });
  await page.goto('/#/deployments/idle/configuration');
  await openCard(page, 'memory');
  const attention = page.getByLabel('Flash attention', { exact: true });
  await expect(
    (await openPicker(attention)).and(
      page.getByRole('button', { name: 'off', exact: true }),
    ),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await pickOption(page.getByLabel('V cache', { exact: true }), 'f16');
  await pickOption(attention, 'off');
  await expect(
    (await openPicker(page.getByLabel('V cache', { exact: true }))).and(
      page.getByRole('button', { name: 'q8_0', exact: true }),
    ),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Discard', exact: true }).click();
  await page.goto('/#/deployments/ready/configuration');
  await openCard(page, 'memory');
  await expect(attention).toBeEnabled();
  await expect(page.getByLabel('V cache', { exact: true })).toBeEnabled();
});
