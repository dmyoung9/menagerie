import { openPicker, pickOption } from './pick-option';
import { test, expect, openAdvanced, openCard } from './fixtures';
import { deploymentDraft } from '../../src/contracts';
import AxeBuilder from '@axe-core/playwright';

test('projectors and MTP heads use matching inventory and None clears both draft aliases', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  Object.assign(model, {
    repo: 'fixture/model',
    source_revision: 'a'.repeat(40),
    metadata: {
      'example.block_count': 32,
      'example.nextn_predict_layers': 1,
      projector: { name: 'Matching projector', path: '/models/projector.gguf' },
    },
  });
  fixture.registry.models.push(
    {
      ...model,
      id: 'head',
      name: 'Matching head',
      local_path: '/models/head.gguf',
      metadata: { 'example.block_count': 1, 'example.nextn_predict_layers': 1 },
    },
    {
      ...model,
      id: 'unrelated',
      name: 'Unrelated head',
      source_revision: 'b'.repeat(40),
      local_path: '/models/other.gguf',
      metadata: { 'example.block_count': 1, 'example.nextn_predict_layers': 1 },
    },
  );
  const schema = fixture.registry.runtimes[0].capabilities!.schema!;
  Object.assign(schema, {
    mmproj: { type: 'string' },
    'spec-type': { type: 'string' },
    'spec-draft-model': { type: 'string' },
    'model-draft': { type: 'string' },
    'spec-draft-n-max': {
      type: 'integer',
      min: 1,
      max: 1048576,
      engine_default: 3,
      label: 'Maximum draft tokens',
    },
    'spec-draft-n-min': {
      type: 'integer',
      min: 0,
      max: 1048576,
      engine_default: 0,
      label: 'Minimum draft tokens',
    },
  });
  const config = fixture.registry.deployments.find((d) => d.id === 'idle')!
    .profile_snapshot!.config;
  Object.assign(config, {
    'spec-type': 'draft-mtp',
    'spec-draft-model': '/old/custom.gguf',
    'model-draft': '/old/alias.gguf',
    extension: 'keep',
  });
  await page.goto('/#/deployments/idle/configuration');
  const projector = page
    .getByRole('region', { name: 'Model capabilities' })
    .getByRole('button', { name: /^Images/ });
  await projector.click();
  const picker = page.getByRole('dialog', { name: 'Image input', exact: true });
  await picker.getByRole('button', { name: /Matching projector/ }).click();
  await expect(projector).toContainText('Matching projector');
  await page.getByRole('button', { name: /^Draft settings/ }).click();
  const draft = page.getByRole('dialog', {
    name: 'Draft settings',
    exact: true,
  });
  const head = draft.getByLabel('MTP head', { exact: true });
  await expect(head).toHaveAttribute('data-value', '/old/custom.gguf');
  await expect(await openPicker(head)).toHaveText([
    'None',
    'Embedded',
    'Configured head (not in matching inventory)',
    'Matching head',
  ]);
  await page.keyboard.press('Escape');
  await pickOption(head, '/models/head.gguf');
  await expect(
    draft.getByLabel('Maximum draft tokens', { exact: true }),
  ).toBeEnabled();
  await pickOption(head, 'embedded');
  await expect(
    draft.getByLabel('Maximum draft tokens', { exact: true }),
  ).toHaveValue('3');
  await pickOption(head, '');
  await expect(
    draft.getByLabel('Maximum draft tokens', { exact: true }),
  ).toHaveCount(0);
  await draft.getByRole('button', { name: 'Done', exact: true }).click();
  await projector.click();
  await picker.getByRole('button', { name: 'Remove projector' }).click();
  await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
  await expect
    .poll(
      () => fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
    )
    .toBe(2);
  const saved = deploymentDraft(
    fixture.writes.find((w) => w.path === '/api/model-setups?expected=1')!.body,
  ).config;
  expect(saved).toMatchObject({ 'spec-type': 'none', extension: 'keep' });
  for (const key of [
    'spec-draft-model',
    'model-draft',
    'mmproj',
    'spec-draft-n-min',
    'spec-draft-n-max',
  ])
    expect(saved).not.toHaveProperty(key);
});

test('a model name containing MTP does not offer Embedded without GGUF evidence', async ({
  page,
  fixture,
}) => {
  fixture.registry.models[0].name = 'Example MTP';
  Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
    'spec-type': { type: 'string' },
    'spec-draft-model': { type: 'string' },
  });
  await page.goto('/#/deployments/idle/configuration');
  await page.getByRole('button', { name: /^Draft settings/ }).click();
  await expect(
    await openPicker(page.getByLabel('MTP head', { exact: true })),
  ).toHaveText(['None']);
});

test('numeric flags are absent until added and seed engine rather than policy defaults', async ({
  page,
  fixture,
}) => {
  const schema = fixture.registry.runtimes[0].capabilities!.schema!;
  Object.assign(schema, {
    temp: {
      type: 'number',
      min: 0,
      max: 5,
      default: 1,
      engine_default: 0.8,
      label: 'Temperature',
    },
    'top-p': {
      type: 'number',
      min: 0,
      max: 1,
      engine_default: 0.95,
      label: 'Top-p',
    },
    'batch-size': {
      type: 'integer',
      min: 1,
      max: 8192,
      default: 512,
      engine_default: 2048,
      label: 'Batch size',
    },
    'ubatch-size': {
      type: 'integer',
      min: 1,
      max: 8192,
      default: 256,
      engine_default: 512,
      label: 'Physical batch',
    },
    threads: {
      type: 'integer',
      min: -1,
      max: 256,
      default: 6,
      engine_default: -1,
      label: 'CPU threads',
    },
    'threads-batch': {
      type: 'integer',
      min: -1,
      max: 256,
      default: 6,
      default_from: 'threads',
      label: 'Batch threads',
    },
  });
  await page.goto('/#/deployments/idle/configuration');
  await expect(page.getByLabel('Temperature', { exact: true })).toHaveValue('');
  await expect(
    page.getByRole('button', { name: 'Discard', exact: true }),
  ).toBeDisabled();
  for (const [category, labels] of [
    [
      'performance',
      ['Batch size', 'Physical batch', 'CPU threads', 'Batch threads'],
    ],
    ['generation', ['Top-p']],
  ] as const) {
    if (category === 'performance') await openAdvanced(page);
    else await openCard(page, 'generation');
    await page
      .getByRole('button', { name: `Add ${category} flags`, exact: true })
      .click();
    const drawer = page.getByRole('dialog', {
      name: `Add ${category} flags`,
      exact: true,
    });
    await expect(drawer.getByRole('spinbutton')).toHaveCount(0);
    await expect(drawer.getByRole('slider')).toHaveCount(0);
    for (const label of labels)
      await drawer.getByRole('checkbox', { name: label, exact: true }).check();
    await drawer
      .getByRole('button', { name: `Add (${labels.length})`, exact: true })
      .click();
  }
  await page.getByLabel('Temperature', { exact: true }).fill('0.8');
  for (const [label, value] of [
    ['Top-p', '0.95'],
    ['Batch size', '2048'],
    ['Physical batch', '512'],
    ['CPU threads', '-1'],
    ['Batch threads', '-1'],
  ]) {
    await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
    await expect(
      page.getByRole('slider', { name: label + ' range', exact: true }),
    ).toBeEnabled();
  }
  await page.getByLabel('Temperature', { exact: true }).fill('0.81');
  await expect(page.getByLabel('Temperature', { exact: true })).toHaveValue(
    '0.81',
  );
  await page.getByLabel('CPU threads', { exact: true }).fill('4');
  await expect(page.getByLabel('Batch threads', { exact: true })).toHaveValue(
    '-1',
  );
  await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
  await expect
    .poll(
      () => fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
    )
    .toBe(2);
  const saved = deploymentDraft(
    fixture.writes.find((w) => w.path === '/api/model-setups?expected=1')!.body,
  ).config;
  expect(saved).toMatchObject({
    temp: 0.81,
    threads: 4,
    'threads-batch': -1,
    'batch-size': 2048,
    'ubatch-size': 512,
    'top-p': 0.95,
  });
});

for (const width of [1440, 576, 320]) {
  test(`draft-token bounds share one accessible range slider at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const legacy = width === 576;
    const keys = legacy
      ? ['draft-min', 'draft-max']
      : ['spec-draft-n-min', 'spec-draft-n-max'];
    Object.assign(fixture.registry.models[0], {
      metadata: {
        'example.block_count': 32,
        'example.nextn_predict_layers': 1,
      },
    });
    Object.assign(fixture.registry.runtimes[0].capabilities!.schema!, {
      'spec-type': { type: 'string' },
      [keys[0]]: {
        type: 'integer',
        min: 0,
        max: 1048576,
        engine_default: 0,
        label: 'Minimum draft tokens',
      },
      [keys[1]]: {
        type: 'integer',
        min: 1,
        max: 1048576,
        engine_default: 3,
        label: 'Maximum draft tokens',
      },
      'top-p': {
        type: 'number',
        min: 0,
        max: 1,
        engine_default: 0.95,
        label: 'Top-p',
      },
      'min-p': {
        type: 'number',
        min: 0,
        max: 1,
        engine_default: 0.05,
        label: 'Min-p',
      },
    });
    Object.assign(
      fixture.registry.deployments.find((d) => d.id === 'idle')!
        .profile_snapshot!.config,
      {
        'top-p': 0.95,
        'min-p': 0.05,
      },
    );
    await page.goto('/#/deployments/idle/configuration');
    const range = page.getByRole('group', {
      name: 'Draft tokens',
      exact: true,
    });
    const minimum = range.getByRole('slider', {
      name: 'Minimum draft tokens range',
      exact: true,
    });
    const maximum = range.getByRole('slider', {
      name: 'Maximum draft tokens range',
      exact: true,
    });
    const minInput = range.getByRole('spinbutton', {
      name: 'Minimum draft tokens',
      exact: true,
    });
    const maxInput = range.getByRole('spinbutton', {
      name: 'Maximum draft tokens',
      exact: true,
    });
    await openCard(page, 'model');
    await openCard(page, 'generation');
    const draftTrigger = page.getByRole('button', { name: /^Draft settings/ });
    const draftDialog = page.getByRole('dialog', {
      name: 'Draft settings',
      exact: true,
    });
    await draftTrigger.click();
    await expect(range).toHaveCount(0);
    await pickOption(
      draftDialog.getByLabel('MTP head', { exact: true }),
      'embedded',
    );
    await expect(range.locator('[data-slot="slider"]')).toHaveCount(1);
    await expect(minInput).toHaveValue('0');
    await expect(maxInput).toHaveValue('3');
    await minimum.focus();
    await page.keyboard.press('ArrowRight');
    await expect(minInput).toHaveValue('1');
    await expect(maxInput).toHaveValue('3');
    await maximum.focus();
    await page.keyboard.press('ArrowRight');
    await expect(maxInput).toHaveValue('4');
    await minInput.fill('2');
    await expect(minimum).toHaveAttribute('aria-valuenow', '2');
    await maximum.focus();
    await page.keyboard.press('Home');
    await expect(maxInput).toHaveValue('2');
    await maxInput.fill('5');
    await minimum.focus();
    await page.keyboard.press('End');
    await expect(minInput).toHaveValue('5');
    await minInput.fill('6');
    await expect(range.getByRole('alert')).toBeVisible();
    await expect(minInput).toBeVisible();
    await expect(maxInput).toBeVisible();
    await expect(
      draftDialog.getByRole('button', { name: 'Done', exact: true }),
    ).toBeDisabled();
    await minInput.fill('1');
    await maxInput.fill('8');
    await expect(minimum).toHaveAttribute('aria-valuenow', '1');
    await expect(maximum).toHaveAttribute('aria-valuenow', '8');
    await range.scrollIntoViewIfNeeded();
    await expect(range.locator('[data-slot="slider-range"]')).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`draft-range-${width}.png`),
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
    await draftDialog
      .getByRole('button', { name: 'Done', exact: true })
      .click();
    await expect(
      page.getByRole('slider', { name: 'Top-p range', exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('slider', { name: 'Min-p range', exact: true }),
    ).toHaveCount(1);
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
    ).config;
    expect(saved).toMatchObject({ [keys[0]]: 1, [keys[1]]: 8 });
    await openCard(page, 'model');
    await draftTrigger.click();
    await pickOption(draftDialog.getByLabel('MTP head', { exact: true }), '');
    await expect(range).toHaveCount(0);
    await draftDialog
      .getByRole('button', { name: 'Cancel', exact: true })
      .click();
    await draftTrigger.click();
    await expect(minInput).toHaveValue('1');
    await expect(maxInput).toHaveValue('8');
    await expect(minimum).toBeEnabled();
  });
}

test('only advertises the installed speculative modes and switching to lookup removes the draft path', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  model.metadata = {
    'example.block_count': 32,
    'example.nextn_predict_layers': 1,
    draft_head: { name: 'Downloaded companion', path: '/models/head.gguf' },
  };
  const schema = fixture.registry.runtimes[0].capabilities!.schema!;
  Object.assign(schema, {
    'spec-type': {
      type: 'string',
      choices: ['none', 'draft-mtp', 'ngram-simple'],
    },
    'spec-draft-model': { type: 'string' },
  });
  const config = fixture.registry.deployments.find((d) => d.id === 'idle')!
    .profile_snapshot!.config;
  Object.assign(config, {
    'spec-type': 'draft-mtp',
    'spec-draft-model': '/models/head.gguf',
  });
  await page.goto('/#/deployments/idle/configuration');
  await page.getByRole('button', { name: /^Draft settings/ }).click();
  const draftPanel = page.getByRole('dialog', {
    name: 'Draft settings',
    exact: true,
  });
  const mode = page.getByLabel('Speculative decoding method', { exact: true });
  await expect(mode).toHaveAttribute('data-value', 'draft-mtp');
  await expect(page.getByLabel('MTP head source')).toHaveAttribute(
    'data-value',
    '/models/head.gguf',
  );
  await expect(await openPicker(mode)).toHaveText([
    'Engine default',
    'Off',
    'Multi-token prediction (MTP)',
    'N-gram lookup',
  ]);
  await page.keyboard.press('Escape');
  await pickOption(mode, 'ngram-simple');
  await expect(page.getByText(/No extra file/)).toBeVisible();
  await expect(page.getByLabel('MTP head source')).toHaveCount(0);
  await draftPanel.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: /^Apply(?: and Reload)?$/ }).click();
  await expect
    .poll(
      () => fixture.registry.deployments.find((d) => d.id === 'idle')?.revision,
    )
    .toBe(2);
  const saved = deploymentDraft(
    fixture.writes.find((w) => w.path === '/api/model-setups?expected=1')!.body,
  ).config;
  expect(saved['spec-type']).toBe('ngram-simple');
  expect(saved).not.toHaveProperty('spec-draft-model');
});
