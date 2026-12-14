import AxeBuilder from '@axe-core/playwright';
import { test, expect } from './fixtures';

for (const width of [1440, 320]) {
  test(`Operations renders byte progress, unknown totals and errors at ${width}px`, async ({
    page,
    fixture,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    fixture.registry.jobs = [
      {
        id: 'legacy',
        revision: 1,
        name: 'Example legacy download',
        state: 'RUNNING',
        created_at: 1,
        progress: 'downloading bytes: 2,714,130,528 / 5887667808 B',
      },
      {
        id: 'known',
        revision: 1,
        name: 'Example measured download',
        state: 'RUNNING',
        created_at: 2,
        progress: 'Downloading',
        transfer: {
          done_bytes: 1073741824,
          total_bytes: 2147483648,
          rate_bytes_per_second: 10485760,
        },
      },
      {
        id: 'unknown',
        revision: 1,
        name: 'Example unknown download',
        state: 'RUNNING',
        created_at: 3,
        transfer: { done_bytes: 512, total_bytes: null },
      },
      {
        id: 'failed',
        revision: 1,
        name: 'Example failed download',
        state: 'FAILED',
        created_at: 4,
        error: 'Connection interrupted',
        transfer: { done_bytes: 50, total_bytes: 100 },
      },
      {
        id: 'verify',
        revision: 1,
        name: 'Example verifying download',
        state: 'RUNNING',
        created_at: 5,
        progress: 'Verifying SHA-256 and reading metadata',
      },
    ];
    await page.goto('/#/activity/operations');
    const activity = page.getByRole('region', { name: 'Activity timeline' });
    await expect(
      activity.getByText('Downloading · 2.5 GiB / 5.5 GiB'),
    ).toBeVisible();
    await expect(activity.getByText('46%', { exact: true })).toBeVisible();
    await expect(
      activity.getByRole('progressbar', {
        name: 'Progress for Example measured download',
      }),
    ).toHaveAttribute('aria-valuenow', '50');
    await expect(
      activity.getByText('10.0 MiB/s · 1m 42s remaining'),
    ).toBeVisible();
    await expect(
      activity.getByRole('progressbar', {
        name: 'Progress for Example unknown download',
      }),
    ).not.toHaveAttribute('aria-valuenow');
    await activity.getByRole('button', { name: 'View error' }).click();
    await expect(activity.getByText('Connection interrupted')).toBeVisible();
    await expect(activity.getByRole('progressbar')).toHaveCount(4);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    expect(
      (await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze())
        .violations,
    ).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath('download-progress.png'),
      fullPage: true,
    });
  });
}

test('Downloads offers the next step for the exact installed result', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  fixture.registry.deployments = [];
  fixture.registry.jobs = [
    {
      id: 'finished',
      revision: 1,
      name: 'Download fixture/vision',
      operation: 'download',
      repo: 'fixture/vision',
      filename: 'vision.gguf',
      state: 'SUCCEEDED',
      created_at: 1,
      result: { id: 'model' },
    },
    {
      id: 'active',
      revision: 1,
      name: 'Download fixture/second',
      operation: 'download',
      repo: 'fixture/second',
      state: 'RUNNING',
      created_at: 2,
      progress: 'Downloading image projector',
      transfer: { done_bytes: 750, total_bytes: 1000 },
    },
    {
      id: 'removed',
      revision: 1,
      name: 'Download fixture/previous',
      operation: 'download',
      repo: 'fixture/previous',
      state: 'SUCCEEDED',
      created_at: 3,
      result: { id: 'removed-model' },
    },
  ];
  await page.goto('/#/models/downloads');
  await expect(
    page.getByRole('heading', { name: 'In progress' }),
  ).toBeVisible();
  const active = page
    .getByRole('listitem')
    .filter({ hasText: 'fixture/second' });
  await expect(active.getByText(/Downloading image projector/)).toBeVisible();
  await expect(active.getByRole('progressbar')).toHaveAttribute(
    'aria-valuenow',
    '75',
  );
  await expect(page.getByText('Installed · ready to deploy')).toBeVisible();
  await expect(page.getByRole('link', { name: 'View model' })).toHaveCount(1);
  const deploy = page.getByRole('button', { name: 'Deploy model' });
  await expect(deploy).toHaveCount(1);
  await deploy.click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('heading', { name: 'Deploy model' }),
  ).toBeVisible();
  await expect(
    dialog.getByLabel('Deployment name', { exact: true }),
  ).not.toHaveValue('');
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test('first download failure offers exact retry and returns to the installed model', async ({
  page,
  fixture,
}) => {
  const model = fixture.registry.models[0];
  fixture.registry.deployments = [];
  fixture.registry.models = [];
  fixture.sets = [];
  const failed = {
    id: 'failed-vision',
    revision: 2,
    name: 'Download fixture/vision',
    operation: 'download',
    repo: 'fixture/vision',
    filename: 'weights-Q4.gguf',
    download_selection: {
      source_revision: 'a'.repeat(40),
      projector: 'mmproj-Q8.gguf',
    },
    state: 'FAILED',
    created_at: fixture.host.ts - 2,
    error: 'Connection interrupted while downloading the image projector',
  };
  fixture.registry.jobs = [failed];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/downloads/failed-vision/retry', async (route) => {
    expect(route.request().postDataJSON()).toEqual({});
    const retry = {
      ...failed,
      id: 'vision-retry',
      retry_of: failed.id,
      error: undefined,
      state: 'QUEUED',
      created_at: fixture.host.ts,
    };
    fixture.registry.jobs.push(retry);
    await route.fulfill({ json: retry });
  });
  await page.goto('/');
  const home = page.getByRole('region', { name: 'Your model workspace' });
  await expect(
    home.getByRole('heading', { name: 'Your model didn’t finish downloading' }),
  ).toBeVisible({ timeout: 3500 });
  await home.getByRole('link', { name: 'Resume setup' }).click();
  await expect(page.getByText(failed.error)).toBeVisible();
  const files = page.getByRole('list', { name: 'Files in this download' });
  const weights = files
    .getByRole('listitem')
    .filter({ hasText: 'weights-Q4.gguf' });
  const projector = files
    .getByRole('listitem')
    .filter({ hasText: 'mmproj-Q8.gguf' });
  await expect(
    weights.getByText('Model weights', { exact: true }),
  ).toBeVisible();
  await expect(
    projector.getByText('Multimodal projector', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Retry download' }).click();
  await expect(
    page.getByRole('heading', { name: 'In progress' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Retry download' }),
  ).toHaveCount(0);

  fixture.registry.models = [model];
  fixture.registry.jobs[1] = {
    ...fixture.registry.jobs[1],
    state: 'SUCCEEDED',
    result: { id: model.id },
  };
  await page.reload();
  await expect(
    page.getByRole('button', { name: 'Retry download' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Deploy model', exact: true }).click();
  await expect(
    page.getByRole('dialog', { name: 'Deploy model' }),
  ).toBeVisible();
  await expect(
    page.getByRole('dialog').getByLabel('Deployment name', { exact: true }),
  ).not.toHaveValue('');
});

test('Cancel applies to one download and shows cancellation before the final result', async ({
  page,
  fixture,
}) => {
  const a = {
    id: 'stop-me',
    revision: 1,
    name: 'Download fixture/stop',
    operation: 'download_files',
    repo: 'fixture/stop',
    state: 'RUNNING',
    created_at: 1,
    progress: 'Downloading',
    transfer: { done_bytes: 55, total_bytes: 100 },
  };
  const b = {
    ...a,
    id: 'leave-alone',
    repo: 'fixture/keep',
    name: 'Download fixture/keep',
    state: 'QUEUED',
  };
  fixture.registry.jobs = [a, b];
  await page.route('**/api/downloads/stop-me/stop', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    a.state = 'STOPPING';
    a.progress = 'Cancelling download…';
    await route.fulfill({ json: a });
  });
  await page.goto('/#/models/downloads');
  const downloadRow = (repo: string) =>
    page.getByRole('listitem').filter({
      has: page.getByRole('heading', { name: repo, exact: true }),
    });
  const target = downloadRow('fixture/stop');
  const neighbor = downloadRow('fixture/keep');
  await target.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(
    target.getByRole('button', { name: 'Cancelling…' }),
  ).toBeDisabled();
  await expect(target.getByText('Cancelling download…')).toBeVisible();
  await expect(
    neighbor.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeEnabled();
  a.state = 'CANCELLED';
  a.progress = 'Download cancelled';
  await expect(target.getByText(/^Download cancelled/)).toBeVisible();
  await expect(
    target.getByRole('button', { name: 'Cancel', exact: true }),
  ).toHaveCount(0);
  await expect(
    neighbor.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeEnabled();
});

test('operation toasts and Activity share real or indeterminate progress', async ({
  page,
  fixture,
}) => {
  const job = {
    id: 'local',
    revision: 1,
    name: 'Add local model',
    operation: 'local-model',
    state: 'RUNNING',
    progress: 'Reading model metadata',
    created_at: 1,
    transfer: null as { done_bytes: number; total_bytes: number } | null,
  };
  fixture.registry.jobs = [job];
  await page.goto('/#/activity/events');
  const toast = page.getByLabel('Operations running');
  const activity = page.getByRole('region', { name: 'Activity timeline' });
  const toastBar = toast.getByRole('progressbar', {
    name: 'Progress for Add local model',
  });
  const activityBar = activity.getByRole('progressbar', {
    name: 'Progress for Add local model',
  });
  await expect(toast).toHaveCount(0);
  await expect(activityBar).toBeVisible();
  await expect(activityBar).not.toHaveAttribute('aria-valuenow');

  await page.goto('/#/settings');
  await expect(toastBar).toBeVisible();
  await expect(toastBar).not.toHaveAttribute('aria-valuenow');

  job.progress = 'Fingerprinting model files';
  job.transfer = { done_bytes: 1048576, total_bytes: 4194304 };
  job.revision++;
  await page.reload();
  await expect(toastBar).toHaveAttribute('aria-valuenow', '25');

  await page.goto('/#/activity/events');
  await expect(toast).toHaveCount(0);
  await expect(activityBar).toHaveAttribute('aria-valuenow', '25');
  await expect(
    activity.getByText('Fingerprinting model files · 1.0 MiB / 4.0 MiB'),
  ).toBeVisible();

  job.state = 'SUCCEEDED';
  job.progress = 'Complete';
  job.transfer = null;
  job.revision++;
  await page.reload();
  await expect(toast).toHaveCount(0);
  const finished = activity.getByRole('listitem').filter({
    has: page.getByRole('heading', { name: 'Add local model', exact: true }),
  });
  await expect(finished.getByText('Done', { exact: true })).toBeVisible();
});

test('engine progress stays current after toast dismissal and Activity navigation', async ({
  page,
  fixture,
}) => {
  const job = {
    id: 'managed-install',
    revision: 1,
    name: 'Install managed engine fixture',
    operation: 'engine-install',
    state: 'QUEUED',
    created_at: Date.now() / 1000,
    progress: 'Queued',
    transfer: null as { done_bytes: number; total_bytes: number } | null,
    error: undefined as string | undefined,
  };
  fixture.registry.jobs = [job];
  const change = (
    state: string,
    progress: string,
    transfer: typeof job.transfer = null,
  ) => {
    Object.assign(job, {
      state,
      progress,
      transfer,
      revision: job.revision + 1,
    });
  };
  await page.goto('/#/settings');
  const toast = page.getByLabel('Operations running');
  await expect(toast.getByText('Queued', { exact: true })).toBeVisible();
  change('RUNNING', 'Downloading archive', {
    done_bytes: 1024 ** 2,
    total_bytes: 4 * 1024 ** 2,
  });
  await expect(toast.getByRole('progressbar')).toHaveAttribute(
    'aria-valuenow',
    '25',
  );
  await toast
    .getByRole('button', { name: /Dismiss progress notification/ })
    .click();
  await expect(toast).toHaveCount(0);
  await page
    .locator('nav')
    .getByRole('link', { name: 'Events', exact: true })
    .first()
    .click();
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  await expect(timeline.getByRole('progressbar')).toHaveAttribute(
    'aria-valuenow',
    '25',
  );
  change('RUNNING', 'Verified SHA-256; extracting engine');
  await expect(
    timeline.getByText('Verified SHA-256; extracting engine', { exact: true }),
  ).toBeVisible();
  await expect(timeline.getByRole('progressbar')).not.toHaveAttribute(
    'aria-valuenow',
  );
  job.error = 'Engine probe failed';
  change('FAILED', 'Failed');
  await expect(
    timeline.getByText('Needs attention', { exact: true }),
  ).toBeVisible();
  await expect(timeline.getByRole('progressbar')).toHaveCount(0);
  await timeline.getByRole('button', { name: 'View error' }).click();
  await expect(
    timeline.getByText('Engine probe failed', { exact: true }),
  ).toBeVisible();
  await page.goto('/#/settings');
  await page.goto('/#/activity/events');
  await expect(
    timeline.getByText('Needs attention', { exact: true }),
  ).toBeVisible();
});

test('managed engine downloads show readable transfer bars in Activity and toasts', async ({
  page,
  fixture,
}) => {
  fixture.registry.jobs = [
    {
      id: 'engine-archive',
      revision: 1,
      name: 'Install llama.cpp example',
      state: 'RUNNING',
      created_at: 1,
      progress: 'Downloading archive 2 of 2',
      transfer: { done_bytes: 1048576, total_bytes: 4194304 },
    },
  ];
  for (const [route, label] of [
    ['/#/activity/events', 'Activity timeline'],
    ['/#/settings', 'Operations running'],
  ]) {
    await page.goto(route);
    const surface = page.getByLabel(label, { exact: true });
    await expect(
      surface.getByRole('progressbar', {
        name: 'Progress for Install llama.cpp example',
      }),
    ).toHaveAttribute('aria-valuenow', '25');
    await expect(
      surface.getByText('Downloading archive 2 of 2 · 1.0 MiB / 4.0 MiB'),
    ).toBeVisible();
  }
});

test('Events and Models Downloads use one timeline and show only recorded file paths', async ({
  page,
  fixture,
}) => {
  const repo = 'LiquidAI/LFM3-Omni-2B-GGUF';
  const timestamp = Math.floor(Date.now() / 1000);
  fixture.registry.jobs = [
    {
      id: 'bf16',
      revision: 1,
      name: 'Download files from ' + repo,
      operation: 'download_files',
      repo,
      state: 'SUCCEEDED',
      created_at: timestamp,
      selected: ['LFM3-Omni-2B-BF16.gguf'],
      result: {
        files: [{ name: 'LFM3-Omni-2B-BF16.gguf', status: 'downloaded' }],
        failed: 0,
      },
    },
    {
      id: 'batch',
      revision: 1,
      name: 'Download files from example/many',
      operation: 'download_files',
      repo: 'example/many',
      state: 'SUCCEEDED',
      created_at: timestamp - 1,
      selected: ['bundle-opaque.gguf'],
      file_names: [
        'folder/a.gguf',
        'folder/b.gguf',
        'mmproj.gguf',
        'folder/d.gguf',
      ],
      result: {
        files: [
          { name: 'folder/a.gguf', status: 'downloaded' },
          { name: 'folder/d.gguf', status: 'failed' },
        ],
        failed: 1,
      },
    },
    {
      id: 'legacy',
      revision: 1,
      name: 'Download files from example/legacy',
      operation: 'download_files',
      repo: 'example/legacy',
      state: 'SUCCEEDED',
      created_at: timestamp - 2,
      selected: ['bundle-not-a-file.gguf', 'gguf-undecodable-00002'],
    },
    {
      id: 'selected',
      revision: 1,
      name: 'Download files from example/standalone',
      operation: 'download_files',
      repo: 'example/standalone',
      state: 'SUCCEEDED',
      created_at: timestamp - 3,
      selected: ['recorded-standalone.gguf', 'bundle-group'],
    },
  ];
  await page.setViewportSize({ width: 390, height: 844 });
  const cases = [
    ['/#/events?type=download', 'Activity timeline'],
    ['/#/models/downloads', 'Recent downloads timeline'],
  ];
  for (const [path, region] of cases) {
    await page.goto(path);
    const timeline = page.getByRole('region', { name: region, exact: true });
    const model = timeline
      .getByRole('listitem')
      .filter({ has: page.getByRole('heading', { name: new RegExp(repo) }) });
    await expect(
      model.getByText('LFM3-Omni-2B-BF16.gguf', { exact: true }),
    ).toBeVisible();
    const batch = timeline
      .getByRole('listitem')
      .filter({ has: page.getByRole('heading', { name: /example\/many/ }) });
    await expect(
      batch.getByText('Partial download', { exact: true }),
    ).toBeVisible();
    await expect(batch.getByText('folder/d.gguf')).toBeHidden();
    await batch.getByText('Show 1 more file').click();
    await expect(batch.getByText('folder/d.gguf')).toBeVisible();
    await expect(timeline.getByText('recorded-standalone.gguf')).toBeVisible();
    await expect(timeline.getByText('File names not recorded')).toBeVisible();
    await expect(timeline.getByText('bundle-not-a-file.gguf')).toHaveCount(0);
    if (path.includes('models'))
      await expect(
        batch.getByRole('link', { name: 'Choose files again' }),
      ).toHaveAttribute('href', /models\/repo\/example\/many/);
  }
});
