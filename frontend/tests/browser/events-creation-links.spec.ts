import { expect, test } from './fixtures';

for (const width of [360, 1440]) {
  test(`creation links jump to an exact historical event beyond the first page at ${width}px`, async ({
    page,
    fixture,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    fixture.sets = [];
    fixture.registry.deployments = [];
    const at = new Date().setHours(12, 5, 0, 0) / 1000;
    type EventRow = {
      seq: number;
      ts: number;
      kind: string;
      deployment_id?: string;
      data: Record<string, unknown>;
    };
    const row = (
      seq: number,
      kind: string,
      data: EventRow['data'],
      deployment_id?: string,
    ): EventRow => ({ seq, ts: at + seq, kind, deployment_id, data });
    const name = 'Shared Bonsai';
    const imported = (seq: number, id: string, state: string) =>
      row(
        seq,
        'job',
        {
          id: `job-${seq}`,
          operation_id: `job-${seq}`,
          name: 'Import deployment: ' + name,
          operation: 'shared_deployment_import',
          state,
        },
        id,
      );
    const events = [
      imported(1, 'share-target', 'SUCCEEDED'),
      imported(2, 'name-twin', 'SUCCEEDED'),
      imported(3, 'failed-only', 'FAILED'),
      imported(4, 'share-target', 'SUCCEEDED'),
      row(
        5,
        'deployment_created',
        { name: 'Example pool', resource: 'pool' },
        'pool-id',
      ),
      row(
        6,
        'deployment_created',
        { name: 'Example deployment', resource: 'deployment' },
        'normal-id',
      ),
      ...Array.from({ length: 56 }, (_, i) =>
        row(i + 7, 'daemon', { state: 'ready' }),
      ),
      row(
        63,
        'deployment_configuration',
        { name: 'Example pool', resource: 'pool' },
        'pool-id',
      ),
      row(64, 'deployment_removed', { name }, 'share-target'),
      row(72, 'pool_deleted', { name: 'Example pool' }, 'pool-id'),
      row(
        66,
        'deployment_configuration',
        { name: 'Example deployment', resource: 'deployment' },
        'normal-id',
      ),
      row(67, 'deployment_removed', { name }, 'name-only'),
      row(68, 'deployment_removed', { name: 'Did not import' }, 'failed-only'),
      row(
        69,
        'deployment',
        { name: 'Example pool', enabled: false },
        'pool-id',
      ),
      row(
        70,
        'deployment_member_moved',
        { name: 'Example deployment' },
        'normal-id',
      ),
      row(
        71,
        'state',
        { to: 'READY', name: 'Example deployment' },
        'normal-id',
      ),
    ];
    await page.route('**/api/events/stream?*', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body: events
          .map(
            (event) => `event: operation\ndata: ${JSON.stringify(event)}\n\n`,
          )
          .join(''),
      }),
    );

    await page.goto('/#/events');
    const timeline = page.getByRole('region', { name: 'Activity timeline' });
    const cards = timeline.locator('[data-event-row]');
    const action = cards.getByRole('link', { name: 'View creation event' });
    await expect(action).toHaveCount(6);
    // Scrolling can now preload the next batch. The link must still focus
    // the exact creation regardless of whether that batch is already present.
    await expect(timeline.locator('[data-focused-event=true]')).toHaveCount(0);
    const afterRemoval = cards.filter({
      has: page.getByRole('heading', {
        name: /^Removed deployment ·/,
      }),
      hasText: name,
    });
    const trackedRemoval = afterRemoval.filter({
      has: page.getByRole('link', { name: 'View creation event' }),
    });
    const knownImport = trackedRemoval.getByRole('link', {
      name: 'View creation event',
    });
    await expect(knownImport).toHaveAttribute('href', '#/events?event=4');
    await expect(
      afterRemoval.filter({
        hasNot: page.getByRole('link', { name: 'View creation event' }),
      }),
    ).toHaveCount(1);
    await expect(
      afterRemoval.getByRole('link', { name: 'Deployment', exact: true }),
    ).toHaveCount(0);
    await expect(
      afterRemoval.getByRole('link', { name: 'Logs', exact: true }),
    ).toHaveCount(0);
    await expect(
      cards.filter({ hasText: 'Did not import' }).getByRole('link'),
    ).toHaveCount(0);
    await expect(
      cards
        .filter({
          has: page.getByRole('heading', { name: /^Removed runtime pool ·/ }),
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveAttribute('href', '#/events?event=5');
    await expect(
      cards
        .filter({
          has: page.getByRole('heading', { name: /^Save configuration ·/ }),
          hasText: 'Example pool',
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveAttribute('href', '#/events?event=5');
    await expect(
      cards
        .filter({
          has: page.getByRole('heading', { name: /^Save configuration ·/ }),
          hasText: 'Example deployment',
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveAttribute('href', '#/events?event=6');

    await expect(
      cards
        .filter({
          has: page.getByRole('heading', { name: /^Disable deployment ·/ }),
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveAttribute('href', '#/events?event=5');
    await expect(
      cards
        .filter({
          has: page.getByRole('heading', {
            name: /^Moved deployment between pools ·/,
          }),
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveAttribute('href', '#/events?event=6');
    await expect(
      cards
        .filter({
          has: page.getByRole('heading', {
            name: 'Load Example deployment',
            exact: true,
          }),
        })
        .getByRole('link', { name: 'View creation event' }),
    ).toHaveCount(0);

    await knownImport.click();
    await expect(page).toHaveURL(/#\/events\?event=4$/);
    const target = timeline.locator('[data-focused-event=true]');
    await expect(target).toHaveCount(1);
    await expect(
      target.getByRole('heading', { name: 'Import deployment: ' + name }),
    ).toBeVisible();
    await expect(target.locator('time').first()).toHaveAttribute(
      'datetime',
      new Date((at + 4) * 1000).toISOString(),
    );
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
    await page.reload();
    await expect(target).toBeInViewport();

    await page.goto('/#/events?type=system&event=5');
    await expect(
      target.getByRole('heading', {
        name: 'Created runtime pool · Example pool',
      }),
    ).toBeVisible();
    await expect(timeline.getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.goto('/#/events?event=999999');
    await expect(
      page
        .getByRole('status')
        .getByText('The linked event is not in the recent timeline.'),
    ).toBeVisible();
    await expect(target).toHaveCount(0);
  });
}
