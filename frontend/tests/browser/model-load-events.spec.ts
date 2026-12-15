import { expect, test } from './fixtures';

test('a model load shows measured milestones instead of repeating internal member states', async ({
  page,
}) => {
  const now = Date.now() / 1000;
  const data = [
    {
      kind: 'state',
      deployment_id: 'ready',
      data: { to: 'STARTING', name: 'Example ready' },
    },
    {
      kind: 'model_load_step',
      deployment_id: 'idle',
      data: { message: 'Starting shared runtime' },
    },
    {
      kind: 'state',
      deployment_id: 'idle',
      data: { to: 'READY', name: 'Example idle' },
    },
    {
      kind: 'model_load_step',
      deployment_id: 'idle',
      data: { message: 'Loading model weights' },
    },
    {
      kind: 'model_load_step',
      deployment_id: 'idle',
      data: { message: 'Model loaded' },
    },
    {
      kind: 'job',
      deployment_id: 'idle',
      data: { name: 'Load model', state: 'SUCCEEDED' },
    },
  ];
  await page.route('**/api/events/stream?*', (route) =>
    route.fulfill({
      contentType: 'text/event-stream',
      body: data
        .map(
          (event, i) =>
            `event: operation\ndata: ${JSON.stringify({ ...event, seq: i + 1, ts: now - 6 + i, data: { ...event.data, operation_id: 'load-1' } })}\n\n`,
        )
        .join(''),
    }),
  );
  await page.goto('/#/events');
  const steps = page
    .getByRole('list', { name: 'Observed steps' })
    .getByRole('listitem');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('Starting shared runtime');
  await expect(steps.nth(1)).toContainText('Loading model weights');
  await expect(steps.nth(2)).toContainText('Model loaded');
});
