import AxeBuilder from '@axe-core/playwright';
import { test, expect, openCard } from './fixtures';

test('discovery keeps the search around and links to the installed artifact', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].repo = 'fixture/model';
  await page.goto('/#/models/discover');
  await page.getByRole('textbox', { name: 'Catalog search' }).fill('fixture');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page
    .getByRole('link', { name: 'Open fixture/model', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Model card' })).toBeVisible();
  await page.getByRole('button', { name: 'Files', exact: true }).click();
  await expect(
    page.getByRole('checkbox', { name: 'Select all visible files' }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Back to Discover' }).click();
  await expect(
    page.getByRole('textbox', { name: 'Catalog search' }),
  ).toHaveValue('fixture');
  await page
    .getByRole('link', { name: 'Open fixture/model', exact: true })
    .click();
  await page
    .getByRole('link', { name: fixture.registry.models[0].name, exact: true })
    .click();
  await expect(
    page.getByRole('region', { name: 'Installed model details' }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Installed weights', exact: true }),
  ).toBeVisible();
});

for (const width of [1440, 390]) {
  test(`quick deploy hands the same draft to the full editor at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
    const example = fixture.registry.models[0];
    example.discovered_capabilities = {
      input: ['text', 'image', 'audio', 'video'],
      output: ['text'],
      decision_model: true,
    };
    example.companion_files = [
      { name: 'fixture-mmproj.gguf', role: 'projector', status: 'downloaded' },
    ];
    example.metadata = {
      ...example.metadata,
      [`${example.architecture}.decision.type`]: 'action',
    };
    Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
      temp: { type: 'number', label: 'Temperature', min: 0, max: 2 },
      'top-p': { type: 'number', label: 'Top-p', min: 0, max: 1 },
      parallel: { type: 'integer', label: 'Parallel', min: 1, max: 16 },
      mmproj: { type: 'string', label: 'Projector' },
    });
    await page.goto('/#/models/installed/model');
    await page
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    const quick = page.getByRole('dialog', {
      name: 'Deploy model',
      exact: true,
    });
    await quick
      .getByLabel('Deployment name', { exact: true })
      .fill('Vision fixture');
    await quick.getByLabel('Context per request').fill('8192');
    await expect(
      quick.getByRole('spinbutton', { name: 'Top-p', exact: true }),
    ).toHaveCount(0);
    await expect(quick.getByText('Chat template', { exact: true })).toHaveCount(
      0,
    );
    const strip = quick.getByRole('region', { name: 'Model capabilities' });
    await expect(strip.getByText('Inputs', { exact: true })).toBeVisible();
    await expect(
      strip.getByText('Output modalities', { exact: true }),
    ).toBeVisible();
    await expect(
      strip.getByText('Capabilities', { exact: true }),
    ).toBeVisible();
    await expect(strip.getByText('Decisions', { exact: true })).toBeVisible();
    await expect(
      strip.getByText(/Not verified|Advertised|Audio|Video/),
    ).toHaveCount(0);
    await strip.getByRole('button', { name: 'Images Needs projector' }).click();
    const picker = page.getByRole('dialog', {
      name: 'Image input',
      exact: true,
    });
    await expect(picker).toBeVisible();
    await expect
      .poll(() =>
        picker.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return (
            Math.abs(bounds.right - innerWidth) < 2 &&
            (innerWidth >= 768
              ? bounds.width < innerWidth
              : Math.abs(bounds.bottom - innerHeight) < 2)
          );
        }),
      )
      .toBe(true);
    await picker
      .getByText('Use a projector file on this computer', { exact: true })
      .click();
    await picker
      .getByRole('textbox', { name: 'Projector file path' })
      .fill('/models/projector.gguf');
    await picker.getByRole('button', { name: 'Use this file' }).click();
    await expect(
      quick.getByRole('button', {
        name: 'Images Projector attached projector.gguf',
      }),
    ).toBeVisible();
    await quick.getByRole('button', { name: 'Customize deployment' }).click();
    const editor = page.getByRole('region', { name: 'Configure deployment' });
    await expect(quick).toBeHidden();
    await expect(
      editor.getByRole('heading', { name: 'Configure deployment' }),
    ).toBeFocused();
    await editor
      .getByRole('button', { name: 'Compatibility', exact: true })
      .click();
    await expect(
      editor.getByRole('button', {
        name: 'Images Projector attached projector.gguf',
      }),
    ).toBeVisible();
    await editor.getByRole('button', { name: 'Hardware & context' }).click();
    await expect(editor.getByLabel('Context per request')).toHaveValue('8192');
    await editor.getByLabel('Concurrent requests').fill('2');
    await expect(
      editor.getByText('16,384 total tokens across 2 requests.'),
    ).toBeVisible();
    await editor
      .getByRole('button', { name: 'Generation', exact: true })
      .click();
    await editor
      .getByRole('spinbutton', { name: 'Top-p', exact: true })
      .fill('0.9');
    await editor
      .getByRole('spinbutton', { name: 'Temperature', exact: true })
      .fill('0.4');
    await editor
      .getByRole('button', { name: 'Deployment', exact: true })
      .click();
    await expect(editor.getByLabel('Deployment name')).toHaveValue(
      'Vision fixture',
    );
    await editor
      .getByRole('button', { name: 'Generation', exact: true })
      .click();
    await expect(
      editor.getByRole('spinbutton', { name: 'Top-p', exact: true }),
    ).toHaveValue('0.9');
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const deploy = editor.getByRole('button', {
      name: 'Deploy model',
      exact: true,
    });
    await expect(deploy).toBeEnabled();
    await expect(deploy).toHaveCSS('opacity', '1');
    const issues = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(issues.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('deployment-generation.png'),
      fullPage: true,
    });
    await editor
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    await expect(editor).toBeHidden();
    await expect(
      page.getByRole('heading', { name: 'Vision fixture', exact: true }),
    ).toBeVisible();
    const saved = fixture.writes.find((w) => w.path === '/api/model-setups');
    expect(saved?.body).toMatchObject({
      config: {
        temp: 0.4,
        'top-p': 0.9,
        parallel: 2,
        'ctx-size': 16384,
        mmproj: '/models/projector.gguf',
      },
    });
  });
}

test('a video hint is hidden until the loaded engine reports video input', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].discovered_capabilities = {
    input: ['text', 'video'],
  };
  let report = false;
  await page.route('**/api/capabilities/preview', (route) =>
    route.fulfill({
      json: {
        model: { input_video: { status: 'supported', evidence: [] } },
        effective: {
          input_video: {
            status: report ? 'supported' : 'unknown',
            evidence: report
              ? [
                  {
                    source: 'runtime',
                    confidence: 'high',
                    detail: 'Current session runtime reports input_video=true',
                  },
                ]
              : [],
          },
        },
        warnings: [],
        recommendations: [],
      },
    }),
  );
  await page.goto('/#/deployments/idle/configuration');
  await openCard(page, 'model');
  const strip = page.getByRole('region', { name: 'Model capabilities' });
  await expect(strip.getByText('Text', { exact: true }).first()).toBeVisible();
  await expect(strip.getByText('Video', { exact: true })).toHaveCount(0);
  report = true;
  await page.reload();
  await openCard(page, 'model');
  await expect(strip.getByText('Video', { exact: true })).toBeVisible();
  await expect(strip.getByRole('button', { name: /^Video/ })).toHaveCount(0);
});

for (const width of [390, 1440]) {
  test(`detected video uses the inline projector picker in Create and Configure at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const model = fixture.registry.models[0];
    model.discovered_capabilities = { input: ['text', 'image', 'video'] };
    model.metadata = {
      ...model.metadata,
      projector: {
        name: 'fixture-vision-projector.gguf',
        path: '/models/fixture-vision-projector.gguf',
        modalities: ['input_image'],
      },
    };
    fixture.registry.runtimes[0].capabilities!.schema!.mmproj = {
      type: 'string',
    };
    await page.route('**/api/capabilities/preview', (route) =>
      route.fulfill({
        json: {
          video_setup: true,
          model: {},
          effective: {},
          warnings: [],
          recommendations: [],
        },
      }),
    );
    await page.goto('/#/deployments/idle/configuration');
    await openCard(page, 'model');
    const configuration = page.getByRole('region', {
      name: 'Model capabilities',
    });
    await configuration
      .getByRole('button', { name: /^Video Needs projector/ })
      .click();
    const picker = page.getByRole('dialog', {
      name: 'Video input',
      exact: true,
    });
    await expect(picker).toBeVisible();
    await picker
      .getByRole('button', { name: /fixture-vision-projector.gguf/ })
      .click();
    await expect(
      configuration.getByRole('button', { name: /^Video Projector attached/ }),
    ).toBeVisible();
    await expect(
      configuration.getByRole('button', { name: /^Images Projector attached/ }),
    ).toBeVisible();

    await page.reload();
    await page.goto('/#/deployments');
    await page
      .locator('.page-head')
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    const create = page.getByRole('dialog', {
      name: 'Deploy model',
      exact: true,
    });
    const video = create.getByRole('button', { name: /^Video/ });
    await video.click();
    await expect(picker).toBeVisible();
    await picker
      .getByRole('button', { name: /fixture-vision-projector.gguf/ })
      .click();
    await expect(video).toHaveAccessibleName(/Video Projector attached/);
    await create
      .getByRole('button', { name: 'Deploy model', exact: true })
      .click();
    expect(
      fixture.writes.find((w) => w.path === '/api/model-setups')?.body,
    ).toMatchObject({
      config: { mmproj: '/models/fixture-vision-projector.gguf' },
    });
    expect(
      fixture.writes.some((w) => /completions|\/start$/.test(w.path)),
    ).toBe(false);
  });
}
