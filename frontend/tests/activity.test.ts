import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  activityEntries,
  activityOutcome,
  activitySections,
  activityType,
} from '../src/lib/activity.ts';
import type { OperationEvent, Job } from '../src/types/index.ts';

test('groups correlated lifecycle steps and job result without merging concurrent attempts', () => {
  const events: OperationEvent[] = [
    {
      seq: 1,
      ts: 1,
      kind: 'state',
      deployment_id: 'd',
      data: { operation_id: 'a', to: 'STARTING', session_id: 'run' },
    },
    {
      seq: 2,
      ts: 2,
      kind: 'state',
      deployment_id: 'd',
      data: { operation_id: 'b', to: 'VALIDATING' },
    },
    {
      seq: 3,
      ts: 3,
      kind: 'state',
      deployment_id: 'd',
      data: { operation_id: 'a', to: 'READY', session_id: 'run' },
    },
    {
      seq: 4,
      ts: 4,
      kind: 'job',
      deployment_id: 'd',
      data: {
        id: 'a',
        operation_id: 'a',
        state: 'SUCCEEDED',
        name: 'Load Example',
      },
    },
  ];
  const job: Job = {
    id: 'a',
    revision: 1,
    created_at: 1,
    state: 'SUCCEEDED',
    name: 'Load Example',
    deployment_id: 'd',
  };
  const result = activityEntries(events, [{ id: 'd', name: 'Example' }], [job]);
  assert.equal(result.length, 2);
  assert.equal(result[0].steps.length, 3);
  assert.equal(result[0].title, 'Load Example');
  assert.equal(result[0].action, 'Load deployment');
  assert.equal(result[0].subject, 'Example');
  assert.equal(result[1].action, 'Load deployment');
  assert.ok(result[0].links.some((l) => l.href.includes('run=run')));
});
test('pressure shows exact measurements; missing historical fields stay missing', () => {
  const rows = activityEntries(
    [
      { seq: 1, ts: 1, kind: 'pressure', data: { active: true } },
      {
        seq: 2,
        ts: 2,
        kind: 'pressure',
        data: {
          active: true,
          conditions: [
            {
              resource: 'GPU 1',
              metric: 'temperature',
              value: 90,
              threshold: 85,
              direction: 'above',
              unit: '°C',
            },
          ],
        },
      },
    ],
    [],
  );
  assert.equal(rows[0].title, 'GPU 1 temperature 90 °C above 85 °C');
  assert.equal(rows[1].title, '—');
  assert.equal(rows[0].state, 'Warning');
});
test('download entries identify their model and link to it', () => {
  const rows = activityEntries(
    [],
    [],
    [
      {
        id: 'download',
        revision: 1,
        created_at: 1,
        state: 'SUCCEEDED',
        operation: 'download',
        name: 'Download example/model · weights.gguf',
        result: { id: 'model' },
      },
    ],
  );
  assert.equal(rows[0].title, 'Download example/model · weights.gguf');
  assert.equal(rows[0].action, 'Download model');
  assert.equal(rows[0].subject, 'example/model · weights.gguf');
  assert.ok(rows[0].links.some((l) => l.href === '#/models/installed/model'));
});
test('legacy lifecycle boundaries batch steps, and legacy job IDs deduplicate', () => {
  const rows = activityEntries(
    [
      {
        seq: 1,
        ts: 1,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'STOPPED', to: 'VALIDATING' },
      },
      {
        seq: 2,
        ts: 2,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'VALIDATING', to: 'QUEUED' },
      },
      {
        seq: 3,
        ts: 3,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'QUEUED', to: 'STARTING' },
      },
      {
        seq: 4,
        ts: 4,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'STARTING', to: 'READY' },
      },
      {
        seq: 5,
        ts: 5,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'READY', to: 'STOPPING' },
      },
      {
        seq: 6,
        ts: 6,
        kind: 'state',
        deployment_id: 'd',
        data: { from: 'STOPPING', to: 'STOPPED' },
      },
      {
        seq: 7,
        ts: 7,
        kind: 'job',
        data: { id: 'legacy-job', state: 'SUCCEEDED' },
      },
    ],
    [{ id: 'd', name: 'Example' }],
    [
      {
        id: 'legacy-job',
        revision: 1,
        name: 'Refresh model templates',
        created_at: 1,
        state: 'SUCCEEDED',
      },
    ],
  );
  assert.equal(rows.length, 3);
  assert.equal(rows[0].title, 'Refresh model templates');
  assert.equal(rows[1].steps.length, 2);
  assert.equal(rows[2].steps.length, 4);
});
test('daemon and telemetry lifecycle events have concrete titles and outcomes', () => {
  const rows = activityEntries(
    [
      { seq: 1, ts: 1, kind: 'daemon', data: { state: 'ready' } },
      {
        seq: 2,
        ts: 2,
        kind: 'collector_error',
        data: { error: 'Fixture sample timed out' },
      },
      { seq: 3, ts: 3, kind: 'collector_recovered', data: {} },
    ],
    [],
  );
  assert.equal(rows[0].title, 'Hardware telemetry restored');
  assert.equal(rows[1].detail, 'Fixture sample timed out');
  assert.equal(rows[1].state, 'Errored');
  assert.equal(rows[2].title, 'Menagerie started');
  assert.equal(rows[2].state, 'Ready');
});

test('completed local imports retain an Activity link to their model', () => {
  const rows = activityEntries(
    [],
    [],
    [
      {
        id: 'import',
        revision: 1,
        operation: 'local-model',
        name: 'Add local model',
        state: 'SUCCEEDED',
        created_at: 1,
        ended_at: 2,
        result: { id: 'artifact-local' },
      },
    ],
  );
  assert.deepEqual(rows[0].links, [
    { label: 'Model', href: '#/models/installed/artifact-local' },
  ]);
});

test('timeline keeps live tasks in calendar order with completed and failed work', () => {
  const now = new Date(2026, 11, 7, 12);
  const ts = now.getTime() / 1000;
  const jobs: Job[] = [
    {
      id: 'download',
      revision: 1,
      name: 'Download Example',
      operation: 'download_files',
      state: 'STOPPING',
      created_at: ts - 300,
    },
    {
      id: 'engine',
      revision: 1,
      name: 'Install Example engine',
      state: 'RUNNING',
      created_at: ts - 15,
    },
    {
      id: 'cancelled',
      revision: 1,
      name: 'Download stopped',
      operation: 'download',
      state: 'CANCELLED',
      created_at: ts - 86400,
    },
    {
      id: 'import',
      revision: 1,
      name: 'Add local model',
      operation: 'local-model',
      state: 'FAILED',
      created_at: ts - 5,
    },
  ];
  const rows = activityEntries(
    [{ seq: 40, ts, kind: 'daemon', data: {} }],
    [],
    jobs,
  );
  const groups = activitySections(rows, now);
  assert.deepEqual(
    groups.map(({ title }) => title),
    ['Today', 'Yesterday'],
  );

  assert.deepEqual(groups[0].entries.map(activityOutcome), [
    'recorded',
    'failed',
    'active',
    'active',
  ]);
  assert.deepEqual(groups[0].entries.slice(2).map(activityType), [
    'engine',
    'download',
  ]);
  assert.equal(activityOutcome(groups[1].entries[0]), 'cancelled');
});

test('only versioned daemon events with the same operation form a clean restart', () => {
  const daemon = (
    seq: number,
    data: OperationEvent['data'],
  ): OperationEvent => ({
    seq,
    ts: seq * 10,
    kind: 'daemon',
    data,
  });
  const rows = activityEntries(
    [
      daemon(6, {
        lifecycle_version: 1,
        state: 'ready',
        operation_id: 'unmatched',
      }),
      daemon(5, {
        lifecycle_version: 1,
        state: 'ready',
        operation_id: 'lost',
        unexpected_stop: true,
      }),
      daemon(3, {
        lifecycle_version: 1,
        state: 'stopped',
        operation_id: 'restart',
      }),
      daemon(4, {
        lifecycle_version: 1,
        state: 'ready',
        operation_id: 'restart',
      }),
      daemon(2, {
        lifecycle_version: 1,
        state: 'stopped',
        operation_id: 'older',
      }),
      daemon(1, { state: 'ready', unexpected_stop: true }),
    ],
    [],
  );
  assert.deepEqual(
    rows.map((row) => row.title),
    [
      'Server started',
      'Server restart',
      'Server restart',
      'Server stopped',
      'Menagerie started',
    ],
  );
  assert.deepEqual(
    rows[1].steps.map((step) => step.ts),
    [50],
  );
  assert.deepEqual(
    rows[2].steps.map((step) => step.ts),
    [30, 40],
  );
  assert.deepEqual(
    rows[3].steps.map((step) => step.ts),
    [20],
  );
  assert.equal(activityOutcome(rows[1]), 'failed');
  assert.equal(activityOutcome(rows[2]), 'success');
  assert.ok(rows.every((row) => activityType(row) === 'system'));
});

test('named removal records describe the action and distinguish a pool from its engine', () => {
  const [pool, deployment] = activityEntries(
    [
      {
        seq: 1,
        ts: 1,
        kind: 'deployment_removed',
        deployment_id: 'gone',
        data: { name: 'Example deployment', pool: 'Example shared pool' },
      },
      {
        seq: 2,
        ts: 2,
        kind: 'pool_deleted',
        deployment_id: 'pool',
        data: { name: 'Example runtime pool', members: [] },
      },
    ],
    [],
  );
  assert.equal(pool.title, 'Removed runtime pool · Example runtime pool');
  assert.equal(pool.action, 'Removed runtime pool');
  assert.equal(pool.subject, 'Example runtime pool');
  assert.equal(pool.detail, 'The installed engine and model files were kept.');
  assert.equal(deployment.title, 'Removed deployment · Example deployment');
  assert.equal(deployment.detail, 'From Example shared pool');
  for (const row of [deployment, pool]) {
    assert.equal(activityType(row), 'deployment');
    assert.equal(row.links.length, 0);
  }
});

test('historical imports keep the event but only link to existing deployments, not generic Downloads', () => {
  const imported: Job = {
    id: 'import',
    revision: 1,
    created_at: 1,
    state: 'SUCCEEDED',
    name: 'Import deployment: Example',
    operation: 'shared_deployment_import',
    deployment_id: 'imported',
    repo: 'fixture/example',
  };
  const completed: OperationEvent = {
    seq: 2,
    ts: 1,
    kind: 'job',
    deployment_id: 'imported',
    data: {
      id: 'import',
      name: imported.name,
      state: 'SUCCEEDED',
      operation: imported.operation,
      repo: imported.repo,
    },
  };
  const live = [{ id: 'imported', name: 'Example', unit_id: 'pool' }];
  const step: OperationEvent = {
    seq: 1,
    ts: 1,
    kind: 'deployment_import_step',
    data: {
      operation_id: imported.id,
      operation: imported.operation,
      deployment_name: 'Example',
      message: 'Acquiring exact model files',
      state: 'RUNNING',
    },
  };
  const entries = activityEntries([step, completed], live, [imported]);
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0].steps, [step, completed]);
  assert.equal(activityType(entries[0]), 'deployment');
  const [existing] = activityEntries([completed], live, [imported]);
  assert.deepEqual(
    existing.links.map((link) => link.label),
    ['Deployment', 'Logs'],
  );
  assert.equal(existing.links[0].href, '#/deployments/pool');
  const [removed] = activityEntries([completed], [], [imported]);
  assert.equal(removed.title, imported.name);
  assert.deepEqual(removed.links, []);
  assert.deepEqual(activityEntries([completed], [])[0].links, []);
});

test('changes open current details if available, but deletion always points to recorded creation', () => {
  const creation = {
    seq: 1,
    ts: 1,
    kind: 'deployment_created',
    deployment_id: 'stable-id',
    data: { name: 'Original', resource: 'deployment' },
  };
  const save = {
    seq: 2,
    ts: 2,
    kind: 'deployment_configuration',
    deployment_id: 'stable-id',
    data: { name: 'Renamed', resource: 'deployment' },
  };
  const removal = {
    seq: 3,
    ts: 3,
    kind: 'deployment_removed',
    deployment_id: 'stable-id',
    data: { name: 'Renamed' },
  };
  const active = [{ id: 'stable-id', name: 'Renamed' }];
  const [current] = activityEntries([creation, save], active);
  assert.deepEqual(
    current.links.map((link) => link.label),
    ['Deployment', 'Logs'],
  );
  const [removed] = activityEntries([creation, save, removal], active);
  assert.deepEqual(removed.links, [
    { label: 'View creation event', href: '#/events?event=1' },
  ]);
  const [, historicalSave] = activityEntries([creation, save, removal], []);
  assert.deepEqual(historicalSave.links, [
    { label: 'View creation event', href: '#/events?event=1' },
  ]);
});
