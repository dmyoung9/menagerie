import { test, expect } from './fixtures';

const oldRevision = 'a'.repeat(40);
const newRevision = 'b'.repeat(40);
const fixtureModel = {
  source: 'huggingface',
  repo: 'demo/publisher-model',
  source_revision: oldRevision,
};
const modelResult = {
  status: 'available',
  reason: null,
  ref: 'main',
  installed_revision: oldRevision,
  upstream_revision: newRevision,
  files: [
    {
      name: 'model-Q4-00001-of-00002.gguf',
      status: 'unchanged',
      size_bytes: 1024,
    },
    {
      name: 'model-Q4-00002-of-00002.gguf',
      status: 'changed',
      size_bytes: 2048,
    },
  ],
  reuse_bytes: 1024,
  download_bytes: 2048,
};

for (const width of [390, 1440]) {
  test(`checks an exact installed variant without writing or downloading at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    Object.assign(fixture.registry.models[0], fixtureModel, {
      upstream_ref: 'main',
    });
    const requests: string[] = [];
    await page.route('**/api/models/model/upstream-update', (route) => {
      requests.push(route.request().method());
      return route.fulfill({ json: modelResult });
    });
    await page.goto('/#/models/installed');
    await expect(
      page.getByRole('button', { name: 'Check for updates' }),
    ).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Check for updates' }).click();
    await expect(
      page.getByText('Update available', { exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Review update' }).click();
    const review = page.getByRole('dialog', { name: 'Review model update' });
    await expect(review).toBeVisible();
    await expect(
      review.getByText('model-Q4-00002-of-00002.gguf'),
    ).toBeVisible();
    await expect(review.getByText(/Estimated download/)).toBeVisible();
    await expect(
      review.getByRole('button', {
        name: /download|apply|change deployments/i,
      }),
    ).toHaveCount(0);
    expect(requests).toEqual(['GET']);
    expect(
      fixture.writes.filter((write) => !write.path.endsWith('/manifest')),
    ).toEqual([]);
    expect(fixture.registry.models[0].source_revision).toBe(oldRevision);
    await page.keyboard.press('Escape');
    await expect(review).toHaveCount(0);
  });
}

test('pinned variant compares with main only when asked and errors never read up to date', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], fixtureModel);
  const requested: boolean[] = [];
  await page.route('**/api/models/model/upstream-update**', (route) => {
    const main = new URL(route.request().url()).searchParams.has(
      'compare_main',
    );
    requested.push(main);
    return route.fulfill({
      json: {
        ...modelResult,
        status: main ? 'could_not_check' : 'pinned',
        reason: main
          ? 'Hugging Face is unavailable.'
          : 'Installed revision stays pinned.',
        files: [],
        reuse_bytes: null,
        download_bytes: null,
      },
    });
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Check for updates' }).click();
  await expect(
    page.getByText('Pinned revision', { exact: true }),
  ).toBeVisible();
  expect(requested).toEqual([false]);
  await page.getByRole('button', { name: 'Compare with main once' }).click();
  await expect(
    page.getByText('Could not check', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Up to date', { exact: true })).toHaveCount(0);
  expect(requested).toEqual([false, true]);
  expect(fixture.writes).toEqual([]);
});
