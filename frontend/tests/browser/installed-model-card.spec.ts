import { test, expect } from './fixtures';

// Public revision checked through the Hub API; README text and registry are
// synthetic fixtures, so the browser never contacts Hugging Face.
const repo = 'Qwen/Qwen2.5-0.5B-Instruct-GGUF';
const revision = '9217f5db79a29953eb74d5343926648285ec7e67';
const endpoint = '**/api/catalog/hf/readme?**';

test('opens the installed publisher card only at the recorded revision', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo,
    source_revision: revision,
  });
  const requests: Array<{ repo: string | null; revision: string | null }> = [];
  await page.route(endpoint, (route) => {
    const query = new URL(route.request().url()).searchParams;
    requests.push({ repo: query.get('repo'), revision: query.get('revision') });
    return route.fulfill({
      json: {
        repo,
        revision,
        content: '# Pinned publisher card\n\n[Usage](./usage.md)',
      },
    });
  });
  await page.goto('/#/models/installed/model');
  await expect(
    page.getByRole('region', { name: 'Installed model details' }),
  ).toBeVisible();
  expect(requests).toEqual([]);
  await page.getByRole('button', { name: 'Model card', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'Pinned publisher card' }),
  ).toBeVisible();
  await expect(page.getByText(revision, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Usage' })).toHaveAttribute(
    'href',
    `https://huggingface.co/${repo}/raw/${revision}/usage.md`,
  );
  expect(requests).toEqual([{ repo, revision }]);
});

test('does not guess a missing installed revision or fetch the default branch', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo,
    source_revision: 'main',
  });
  let fetches = 0;
  await page.route(endpoint, (route) => {
    fetches += 1;
    return route.abort();
  });
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Model card', exact: true }).click();
  await expect(
    page.getByText(
      'No pinned Hugging Face revision was recorded for this model.',
    ),
  ).toBeVisible();
  expect(fetches).toBe(0);
});

test('rejects a mismatched card and treats a null card as unavailable', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo,
    source_revision: revision,
  });
  let fetches = 0;
  await page.route(endpoint, (route) =>
    route.fulfill({
      json:
        ++fetches === 1
          ? { repo, revision: 'main', content: '# Wrong revision' }
          : { repo, revision, content: null },
    }),
  );
  await page.goto('/#/models/installed/model');
  await page.getByRole('button', { name: 'Model card', exact: true }).click();
  await expect(
    page.getByText('Could not load the pinned model card.'),
  ).toBeVisible();
  await expect(page.getByText('Wrong revision')).toHaveCount(0);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(
    page.getByText('No model card is available for this revision.'),
  ).toBeVisible();
  expect(fetches).toBe(2);
});

test('installed capability details keep publisher claims distinct from observed inference', async ({
  page,
  fixture,
}) => {
  Object.assign(fixture.registry.models[0], {
    source: 'huggingface',
    repo,
    source_revision: revision,
    discovered_capabilities: {
      input: ['text', 'image', 'audio'],
      findings: {
        input_image: {
          status: 'supported',
          value: true,
          evidence: [
            {
              source: 'model-card',
              detail: 'Publisher describes image input',
              confidence: 'medium',
            },
          ],
        },
        input_audio: {
          status: 'supported',
          value: true,
          evidence: [
            {
              source: 'inference-test',
              detail: 'Audio test returned a response',
              confidence: 'high',
            },
          ],
        },
      },
      recommendations: [
        {
          parameter: 'temperature',
          value: 0.6,
          compatible: null,
          source: 'model-card',
          detail: 'Publisher example',
        },
      ],
    },
  });
  await page.goto('/#/models/installed/model');
  await page.getByText('What Menagerie knows about this model').click();
  await expect(
    page.getByText('Indicated by metadata', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText('Verified by inference', { exact: false }),
  ).toBeVisible();
  await expect(
    page.getByText('Unknown', { exact: true }).first(),
  ).toBeVisible();
  await expect(page.getByText('Publisher-recommended settings')).toBeVisible();
});
