import { expect, test } from './fixtures';

type Motion = {
  key: string;
  surface: string;
  duration: number;
  delay: number;
  frames: Keyframe[];
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const motions: Motion[] = [];
    Object.defineProperty(window, 'motions', { value: motions });
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (frames, options) {
      if (
        this instanceof HTMLElement &&
        this.dataset.makeRoomItem &&
        Array.isArray(frames) &&
        typeof options === 'object'
      ) {
        motions.push({
          key: this.dataset.makeRoomItem,
          surface:
            this.closest<HTMLElement>('[data-make-room]')!.dataset.makeRoom!,
          duration: Number(options.duration),
          delay: Number(options.delay),
          frames,
        });
      }
      return animate.call(this, frames, options);
    };
  });
});

declare global {
  interface Window {
    motions: Motion[];
    emitOperation: (data: object) => void;
  }
}

test('model grids stagger their 500 ms entrance and moves, and respect reduced motion', async ({
  page,
}) => {
  await page.route('**/api/catalog/hf?*', async (route) => {
    const byDownloads =
      new URL(route.request().url()).searchParams.get('sort') === 'downloads';
    const names = byDownloads ? ['beta', 'alpha'] : ['alpha', 'beta'];
    await route.fulfill({
      json: names.map((name) => ({ id: 'fixture/' + name })),
    });
  });
  await page.goto('/#/models/discover');
  const cards = page.locator('[data-make-room="grid"] [data-model-card]');
  await expect(cards.first()).toHaveAttribute('aria-label', 'fixture/alpha');
  const collect = () => page.evaluate(() => window.motions.splice(0));
  const entrance = await collect();
  expect(
    entrance.map(({ duration, delay, surface }) => [duration, delay, surface]),
  ).toEqual([
    [500, 0, 'grid'],
    [500, 12, 'grid'],
  ]);
  expect(
    entrance.every(({ frames }) =>
      frames.every(({ opacity }) => opacity === undefined),
    ),
  ).toBe(true);

  await page.getByRole('radio', { name: 'Most downloaded' }).check();
  await expect(cards.first()).toHaveAttribute('aria-label', 'fixture/beta');
  const moves = await collect();
  expect(moves.map(({ duration, delay }) => [duration, delay])).toEqual([
    [500, 0],
    [500, 12],
  ]);
  expect(
    moves.every(({ frames }) =>
      String(frames[0].transform).startsWith('translate('),
    ),
  ).toBe(true);
  expect(moves.every(({ frames }) => frames[0].opacity === undefined)).toBe(
    true,
  );

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('radio', { name: 'Trending' }).check();
  await expect(cards.first()).toHaveAttribute('aria-label', 'fixture/alpha');
  expect(await collect()).toEqual([]);
  expect(
    await cards.first().evaluate((card) => card.getAnimations().length),
  ).toBe(0);
});

test('timeline insertion moves existing rows together, without replaying on a content-only update', async ({
  page,
  fixture,
}) => {
  await page.addInitScript(() => {
    class FixtureEventStream extends EventTarget {
      close() {}
    }
    const source = new FixtureEventStream();
    Object.defineProperty(window, 'EventSource', {
      value: function () {
        return source;
      },
    });
    window.emitOperation = (data) =>
      source.dispatchEvent(
        new MessageEvent('operation', { data: JSON.stringify(data) }),
      );
  });
  const ts = new Date().setHours(12, 0, 0, 0) / 1000;
  fixture.registry.jobs = [
    {
      id: 'download',
      revision: 1,
      name: 'Download sample weights',
      operation: 'download',
      state: 'RUNNING',
      created_at: ts - 60,
      transfer: { done_bytes: 1, total_bytes: 4 },
    },
  ];
  await page.goto('/#/events');
  const timeline = page.getByRole('region', { name: 'Activity timeline' });
  const progress = timeline.getByRole('progressbar');
  await expect(progress).toHaveAttribute('aria-valuenow', '25');
  const collect = () => page.evaluate(() => window.motions.splice(0));
  await collect();

  await page.evaluate(
    (ts) =>
      window.emitOperation({
        seq: 42,
        ts,
        kind: 'daemon',
        data: { state: 'ready' },
      }),
    ts,
  );
  await expect(
    timeline.getByRole('heading', { name: 'Menagerie started' }),
  ).toBeVisible();
  const moves = await collect();
  expect(moves).toHaveLength(2);
  expect(
    moves.every(
      ({ duration, delay, surface }) =>
        duration === 500 && delay === 0 && surface === 'timeline',
    ),
  ).toBe(true);
  expect(
    moves.some(({ frames }) => frames[0].transform === 'translateY(-7px)'),
  ).toBe(true);
  expect(
    moves.every(({ frames }) =>
      frames.every(({ opacity }) => opacity === undefined),
    ),
  ).toBe(true);
  expect(
    moves.some(({ frames }) =>
      String(frames[0].transform).startsWith('translate('),
    ),
  ).toBe(true);

  fixture.registry.jobs[0].transfer!.done_bytes = 3;
  await expect(progress).toHaveAttribute('aria-valuenow', '75', {
    timeout: 10000,
  });
  expect(await collect()).toEqual([]);
});
