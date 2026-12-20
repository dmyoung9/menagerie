import type { AppStatus } from '../../src/types';
import type { Page } from '@playwright/test';
import { test as base, expect } from './network';
import type {
  Deployment,
  DeploymentDraft,
  DeploymentSet,
  ProfileSnapshot,
  ServingDeployment,
  Registry,
  HostSnapshot,
  GpuSnapshot,
} from '../../src/types';
import * as contracts from '../../src/contracts';

export type Fixture = {
  registry: Required<
    Pick<Registry, 'models' | 'runtimes' | 'deployments' | 'jobs'>
  >;
  host: HostSnapshot & { ts: number; gpus: GpuSnapshot[] };
  appVersion?: AppStatus['version'];
  appUpdate?: AppStatus['app_update'];
  appUpdateRelease?: AppStatus['app_update_release'];
  latestThroughput?: AppStatus['latest_request_throughput'];
  currentThroughput?: AppStatus['current_request_throughput'];
  modelThroughput?: AppStatus['model_request_throughput'];
  modelQueue?: AppStatus['model_request_queue'];
  writes: { path: string; body: unknown }[];
  sets: DeploymentSet[];
  unexpected: string[];
  errors: string[];
  failSave: boolean;
  holdSave: boolean;
  releaseSave: () => void;
  conflictSave: boolean;
  jobCounter: number;
  gatedRepository?: boolean | string;
  downloadFailure?: string;
};

export async function openAdvanced(page: Page) {
  const summary = page
    .locator('[data-settings-section="memory"] summary')
    .filter({ visible: true });
  await expect(summary).toBeVisible();
  if (
    !(await summary
      .locator('..')
      .evaluate((element) => (element as HTMLDetailsElement).open))
  )
    await summary.click();
}

export async function openIdentity(page: Page) {
  const summary = page.locator('[data-settings-section="identity"] summary');
  await expect(summary).toBeVisible();
  if (
    !(await summary
      .locator('..')
      .evaluate((element) => (element as HTMLDetailsElement).open))
  )
    await summary.click();
}

export async function openCard(page: Page, name: string) {
  const section = page
    .locator(`[data-settings-section="${name}"]`)
    .filter({ visible: true });
  await expect(section).toBeVisible();
  // Collapsible sections expose a disclosure; non-collapsible sections and
  // read-only "Pool policy" panels render their content without one, so
  // "opening" is a no-op. Prefer the section's own disclosure over a nested
  // CardAdvanced sub-card.
  const summary = section
    .locator(
      '[data-slot="card"] > details > summary, [data-card-advanced] > summary',
    )
    .filter({ visible: true })
    .first();
  if (!(await summary.count())) return;
  if (
    !(await summary
      .locator('..')
      .evaluate((element) => (element as HTMLDetailsElement).open))
  )
    await summary.click();
}

export const test = base.extend<{ fixture: Fixture }>({
  fixture: [
    async ({ page }, use) => {
      const profileSnapshot: ProfileSnapshot = {
        artifact_id: 'model',
        runtime_id: 'engine',
        config: { 'ctx-size': 8192, parallel: 1, 'gpu-layers': 'all' },
        raw_args: [],
        catalog: {},
      };
      const deployment = (
        id: string,
        state: string,
        enabled = true,
      ): Deployment => ({
        ...{
          id,
          name: `Example ${id}`,
          alias: id,
          revision: 1,
          state,
          enabled,
          residency: 'on-demand',
          priority: 50,
          idle_timeout: 300,
          queue_timeout: 300,
          gpu: 0,
          port: id === 'ready' ? 8120 : 8121,
          allow_eviction: false,
          artifact_id: profileSnapshot.artifact_id,
          runtime_id: profileSnapshot.runtime_id,
          config: profileSnapshot.config,
          raw_args: profileSnapshot.raw_args,
          catalog: profileSnapshot.catalog,
          profile_snapshot: profileSnapshot,
          lifecycle: { serving: enabled },
        },
      });
      const fixture: Fixture = {
        registry: {
          models: [
            {
              id: 'model',
              revision: 1,
              name: 'Example 27B with a deliberately long model name for responsive verification',
              format: 'gguf',
              size_bytes: 8 * 1024 ** 3,
              architecture: 'example',
              source: 'local',
              local_path: '/models/example.gguf',
              discovered_capabilities: {
                tools: true,
                input: ['text', 'image'],
                reasoning: { supported: true },
              },
            },
          ],
          runtimes: [
            {
              id: 'engine',
              revision: 1,
              name: 'Example engine',
              engine: 'llama.cpp',
              execution_kind: 'native',
              capabilities: {
                formats: ['gguf'],
                flags: ['models-preset'],
                schema: {
                  'ctx-size': {
                    type: 'integer',
                    min: 512,
                    max: 131072,
                    default: 8192,
                  },
                  parallel: { type: 'integer', min: 1, max: 8, default: 1 },
                  threads: {
                    type: 'integer',
                    min: 1,
                    max: 128,
                    default: 8,
                    engine_default: 8,
                  },
                  'gpu-layers': { type: 'string', default: 'all' },
                },
              },
            },
          ],
          deployments: [
            { ...deployment('ready', 'READY'), port: null },
            { ...deployment('idle', 'STOPPED'), port: null },
            { ...deployment('inactive', 'STOPPED', false), port: null },
          ],
          jobs: [],
        },
        host: {
          ts: Date.now() / 1000,
          cpu_count: 8,
          cpu_percent: 12,
          gpus: [
            {
              index: 0,
              name: 'Fixture GPU',
              used_mib: 4096,
              free_mib: 12288,
              total_mib: 16384,
              utilization: 18,
            },
          ],
          ram_total_mib: 32768,
          ram_available_mib: 24000,
          deployments: { ready: { gpu_mib: 3072 } },
          processes: [],
        },
        writes: [],
        sets: [
          {
            id: 'pool',
            revision: 1,
            name: 'Example pool',
            engine_pool: true,
            runtime_id: 'engine',
            gpu: 0,
            port: 8129,
            max_loaded: 4,
            residency: 'on-demand',
            priority: 50,
            idle_timeout: 300,
            allow_eviction: false,
            queue_timeout: 300,
            enabled: true,
            state: 'STOPPED',
            multi_model: true,
            member_ids: ['ready', 'idle', 'inactive'],
            members: [],
            lifecycle: { serving: false },
          },
        ],
        unexpected: [],
        errors: [],
        failSave: false,
        holdSave: false,
        releaseSave: () => {},
        conflictSave: false,
        jobCounter: 0,
      };
      page.on('pageerror', (error) => fixture.errors.push(String(error)));
      const serving = (): ServingDeployment[] => {
        const owned = new Set(
          fixture.sets.flatMap((group) => group.member_ids),
        );
        return [
          ...fixture.sets.map((group) => ({
            ...group,
            members: fixture.registry.deployments.filter((member) =>
              group.member_ids.includes(member.id),
            ),
          })),
          ...fixture.registry.deployments
            .filter((member) => !owned.has(member.id))
            .map((member) => ({
              ...member,
              multi_model: false as const,
              member_ids: [member.id],
              members: [member],
            })),
        ];
      };
      page.on('console', (message) => {
        if (
          message.type() === 'error' &&
          !message.text().startsWith('Failed to load resource:')
        )
          fixture.errors.push(message.text());
      });
      await page.route('**/api/**', async (route) => {
        const request = route.request(),
          url = new URL(request.url()),
          path = url.pathname;
        if (
          url.origin === 'https://huggingface.co' &&
          path.startsWith('/api/avatars/')
        ) {
          return route.fulfill({
            status: 404,
            headers: { 'Access-Control-Allow-Origin': '*' },
          });
        }
        const body: unknown =
          request.method() === 'POST' ? request.postDataJSON() : null;
        const send = (value: unknown, status = 200) =>
          route.fulfill({
            status,
            contentType: 'application/json',
            body: JSON.stringify(value),
          });
        if (body) {
          expect(request.headers()['x-menagerie-token']).toBe('fixture-token');
          if (path === '/api/models/local/pick')
            return send(
              { detail: 'System picker is unavailable in this fixture.' },
              503,
            );
          fixture.writes.push({ path: path + url.search, body });
        }
        const b = body as {
          repo?: string;
          filename?: string;
          revision?: string;
          selected?: string[];
        };
        if (path === '/api/system')
          return route.fulfill({
            json: { restart_supported: false, boot_id: 'fixture-boot' },
          });
        if (path === '/api/status')
          return send({
            csrf_token: 'fixture-token',
            version: fixture.appVersion ?? '2.0.0',
            app_update: fixture.appUpdate,
            app_update_release: fixture.appUpdateRelease,
            queue: 0,
            gateway: '/v1',
            gateway_url: 'http://127.0.0.1:8001/v1',
            state_path: '/fixtures',
            host: fixture.host,
            latest_request_throughput: fixture.latestThroughput,
            current_request_throughput: fixture.currentThroughput,
            model_request_throughput: fixture.modelThroughput,
            model_request_queue: fixture.modelQueue,
            settings: {
              gpu_headroom_mib: 2048,
              ram_headroom_mib: 4096,
              temperature_limit: 85,
              sample_seconds: 2,
              retention_days: 7,
              summary_days: 90,
              history_quota_mib: 512,
              max_queue: 32,
              expose_on_demand: true,
            },
            deployments: fixture.registry.deployments,
            serving_deployments: serving(),
          });
        if (path.startsWith('/api/registry/'))
          return send(
            Object.entries(fixture.registry).find(
              ([key]) => key === path.split('/').at(-1),
            )?.[1] || [],
          );
        // Most tests exercise the baseline layout. New settings tests
        // explicitly advertise the effective-settings capability above this route.
        if (/^\/api\/deployments\/[^/]+\/effective-settings$/.test(path))
          return send(
            { error: 'Endpoint unavailable on baseline fixture' },
            404,
          );
        if (path === '/api/integration/opencode')
          return send({ endpoint: 'http://127.0.0.1:8001/v1' });
        if (/^\/api\/deployments\/[^/]+\/live$/.test(path))
          return send({ error: 'Push unavailable in baseline fixture' }, 503);
        if (path === '/api/events/history')
          return route.fulfill({
            json: { events: [], requests: [], next: null },
          });
        if (path === '/api/events/origins')
          return route.fulfill({ json: { origins: {} } });
        if (path === '/api/events/stream')
          return route.fulfill({
            contentType: 'text/event-stream',
            body: `event: operation\ndata: ${JSON.stringify({ seq: 1, ts: fixture.host.ts, kind: 'state', deployment_id: 'idle', data: { to: 'STOPPED', reason: 'Idle unload' } })}\n\nevent: telemetry\ndata: ${JSON.stringify(fixture.host)}\n\n`,
          });
        if (path === '/api/history/metrics')
          return send([
            { ...fixture.host, ts: fixture.host.ts - 60 },
            fixture.host,
          ]);
        if (path.endsWith('/throughput/current'))
          return send({
            inflight: 0,
            current: null,
            last: null,
            sampled_at: fixture.host.ts,
            trend: [],
          });
        if (path.endsWith('/performance') || path.endsWith('/throughput'))
          return send([]);
        if (path === '/api/settings' && body) return send(body);
        if (path === '/api/history/sessions')
          return send([
            {
              id: 'session',
              started_at: fixture.host.ts,
              deployment_snapshot: fixture.registry.deployments[0],
              outcome: 'Complete',
              peak_gpu_mib: 3072,
            },
          ]);
        if (path.startsWith('/api/history/')) return send([]);
        if (path.endsWith('/engine-recommendation'))
          return send({ engine: 'llama.cpp', reason: 'GGUF engine' });
        if (path === '/api/engines/releases') return send({ engines: [] });
        if (path.startsWith('/api/runtimes/') && path.endsWith('/capabilities'))
          return send(
            fixture.registry.runtimes.find((r) => r.id === path.split('/')[3])
              ?.capabilities || {},
          );
        if (path.endsWith('/logs'))
          return send({ text: 'Runtime ready\nNo requests in flight' });
        if (path === '/api/capabilities/preview')
          return send({
            model: { reasoning: { status: 'unknown', evidence: [] } },
            effective: { reasoning: { status: 'unknown', evidence: [] } },
            warnings: [],
            recommendations: [],
          });
        if (path === '/api/resources/preview') {
          const input = contracts.resourcePreviewRequest(body);
          const members = input.members.map((m, i: number) => {
            return {
              key: String(i),
              name: m.name,
              gpu: m.gpu,
              estimate: {
                peak_mib: 4096,
                ram_mib: 0,
                file_size_bytes: 2048 * 1048576,
                kv_mib: 2048,
                profile_hash: 'fixture-config',
                components: {
                  Weights: 2048,
                  'KV cache': 2048,
                },
                basis: 'derived',
                sample_count: 0,
                provenance: 'Fixture estimate',
              },
              recommendation: {
                context_key: 'ctx-size',
                context_recommended_max: 32768,
                context_default: 8192,
                gpu_layers_max: 32,
                reason: 'Estimated with peers and desktop reserve',
              },
            };
          });
          return send({
            members,
            gpus: [
              {
                ...fixture.host.gpus[0],
                headroom_mib: 2048,
                draft_mib: 4096 * members.length,
                remaining_mib: 10240 - 4096 * members.length,
                status: members.length > 2 ? 'over_budget' : 'within_budget',
              },
            ],
            sample_ts: fixture.host.ts,
            ram_available_mib: 24000,
            ram_headroom_mib: 4096,
            ram_draft_mib: 0,
            ram_remaining_mib: 19904,
            note: 'Preview only; launch rechecks capacity.',
          });
        }
        if (
          path === '/api/deployments' ||
          path === '/api/model-setups' ||
          path === '/api/deployment-sets'
        ) {
          if (fixture.holdSave)
            await new Promise<void>((resolve) => {
              fixture.releaseSave = resolve;
            });
          if (fixture.failSave)
            return send({ error: 'Alias already exists' }, 409);
          const input =
            path === '/api/deployment-sets'
              ? contracts.deploymentSetDraft(body)
              : contracts.deploymentDraft(body);
          const id = input.id || 'created';
          if (fixture.conflictSave) {
            // A concurrent change committed behind the user: bump the revision
            // and move a field the client did not. The client reviews the fresh
            // value and re-saves; it never overwrites the user's edits.
            if (path === '/api/deployment-sets') {
              const idx = fixture.sets.findIndex((group) => group.id === id);
              if (idx >= 0) {
                const set = fixture.sets[idx];
                fixture.sets[idx] = {
                  ...set,
                  revision: set.revision + 1,
                  idle_timeout: 600,
                };
                fixture.registry.deployments = fixture.registry.deployments.map(
                  (d) =>
                    set.member_ids.includes(d.id)
                      ? { ...d, revision: d.revision + 1 }
                      : d,
                );
              }
            } else {
              const idx = fixture.registry.deployments.findIndex(
                (d) => d.id === id,
              );
              if (idx >= 0) {
                const d = fixture.registry.deployments[idx];
                fixture.registry.deployments[idx] = {
                  ...d,
                  revision: d.revision + 1,
                  idle_timeout: 600,
                };
              }
            }
            fixture.conflictSave = false;
            return send(
              { error: 'Revision changed; refresh before saving' },
              400,
            );
          }
          const member = (
            draft: import('../../src/types').DeploymentDraft,
            memberId: string,
          ): Deployment => ({
            ...deployment(memberId, 'STOPPED'),
            ...draft,
            id: memberId,
            profile_snapshot: {
              artifact_id: draft.artifact_id,
              runtime_id: draft.runtime_id,
              config: draft.config,
              raw_args: draft.raw_args,
              catalog: draft.catalog,
            },
          });
          const raw = body as {
            pool?: {
              id?: string;
              name: string;
              enabled?: boolean;
              [key: string]: unknown;
            };
            pool_id?: string;
          };
          const slugify = (text: string) =>
            text
              .toLowerCase()
              .replace(/[^a-z0-9._-]+/g, '-')
              .replace(/^-+|-+$/g, '') || 'pool';
          // Wizard new-pool: the model POSTs an inline pool spec plus one
          // pooled member (port null). Create the set and register the member.
          if (path === '/api/model-setups' && raw.pool) {
            const poolSpec = raw.pool;
            const poolId = poolSpec.id ?? slugify(poolSpec.name);
            const memberId = `${poolId}-member`;
            const poolMember: Deployment = {
              ...member(input as DeploymentDraft, memberId),
              unit_id: poolId,
            };
            const saved: DeploymentSet = {
              ...poolSpec,
              id: poolId,
              enabled: poolSpec.enabled ?? false,
              multi_model: true,
              revision: 1,
              state: 'STOPPED',
              members: [poolMember],
              member_ids: [memberId],
              lifecycle: { serving: poolSpec.enabled },
            };
            fixture.sets = [
              ...fixture.sets.filter((group) => group.id !== poolId),
              saved,
            ];
            fixture.registry.deployments = [
              ...fixture.registry.deployments.filter(
                (d) => d.unit_id !== poolId,
              ),
              poolMember,
            ];
            // The endpoint returns the created member deployment, as the
            // backend does; the wizard stores that row and completes from it.
            return send(poolMember);
          }
          // Wizard join-pool: the model POSTs pool_id and is appended to an
          // existing set as a pooled member.
          if (path === '/api/model-setups' && raw.pool_id) {
            const poolId = raw.pool_id;
            const existing = fixture.sets.find((group) => group.id === poolId);
            if (!existing) return send({ error: 'Pool not found' }, 404);
            const memberId = `${poolId}-member-${Date.now()}`;
            const poolMember: Deployment = {
              ...member(input as DeploymentDraft, memberId),
              unit_id: poolId,
            };
            fixture.sets = fixture.sets.map((group) =>
              group.id === poolId
                ? {
                    ...group,
                    members: [...group.members, poolMember],
                    member_ids: [...group.member_ids, memberId],
                    revision: group.revision + 1,
                  }
                : group,
            );
            fixture.registry.deployments = [
              ...fixture.registry.deployments.filter((d) => d.id !== memberId),
              poolMember,
            ];
            return send(poolMember);
          }
          if ('members' in input) {
            const members = input.members.map((draft, i) => ({
              ...member(draft, `${id}-${i}`),
              unit_id: id,
            }));
            const saved: DeploymentSet = {
              ...input,
              id,
              revision: 1,
              state: 'STOPPED',
              multi_model: true,
              members,
              member_ids: members.map((m) => m.id),
              lifecycle: { serving: input.enabled },
            };
            fixture.sets = [
              ...fixture.sets.filter((group) => group.id !== id),
              saved,
            ];
            fixture.registry.deployments = [
              ...fixture.registry.deployments.filter((d) => d.unit_id !== id),
              ...members,
            ];
            return send(saved);
          }
          const saved = member(input, id);
          saved.revision =
            (fixture.registry.deployments.find((d) => d.id === id)?.revision ||
              0) + 1;
          fixture.registry.deployments = [
            ...fixture.registry.deployments.filter((d) => d.id !== id),
            saved,
          ];
          return send(saved);
        }
        // Stage 4: desired/applied split + explicit queued-apply. A new unit is
        // never pending (nothing has been activated to apply against).
        if (/^\/api\/deployments\/[^/]+\/pending$/.test(path))
          return send({
            unit_id: path.split('/').at(2),
            unit_name: null,
            multi_model: false,
            op: null,
            desired_rev: '',
            applied_rev: null,
            pending: false,
            scope_fingerprint: '',
            affected_ids: [],
            affected: [],
          });
        if (/^\/api\/deployments\/[^/]+\/review-apply$/.test(path))
          return send({
            plan_token: 'reviewed-fixture',
            scope_fingerprint: 'fixture-scope',
            affected: ['Example pool'],
            stop_names: [],
            errors: [],
            loaded: true,
            inflight: 0,
          });
        if (/^\/api\/deployments\/[^/]+\/request-apply$/.test(path)) {
          fixture.registry.jobs.push({
            id: `job-${++fixture.jobCounter}`,
            name: 'Apply changes when idle',
            state: 'QUEUED',
            revision: 1,
            created_at: fixture.host.ts,
          });
          return send({
            op: {
              state: 'QUEUED',
              token: (body as { token?: string })?.token || 'apply-token',
              scope_fingerprint:
                (body as { scope_fingerprint?: string })?.scope_fingerprint ||
                '',
              drain_deadline: fixture.host.ts + 30,
              created_at: fixture.host.ts,
              ended_at: null,
              error: null,
              rolled_back: null,
              needs_revalidation: false,
            },
            job_id: `job-${fixture.jobCounter}`,
          });
        }
        if (/^\/api\/deployments\/[^/]+\/cancel$/.test(path))
          return send({
            op: {
              state: 'CANCELLED',
              token: (body as { token?: string })?.token || 'apply-token',
              scope_fingerprint: '',
              drain_deadline: null,
              created_at: fixture.host.ts,
              ended_at: fixture.host.ts,
              error: null,
              rolled_back: null,
              needs_revalidation: false,
            },
          });
        if (path.endsWith('/validate'))
          return send({
            errors: [],
            warnings: ['1.0 GiB over budget'],
            estimates: {
              idle: {
                peak_mib: 6800,
                ram_mib: null,
                basis: 'observed',
                sample_count: 2,
                file_size_bytes: 8 * 1024 ** 3,
                kv_mib: null,
                profile_hash: 'fixture-config',
                provenance: 'Observed fixture peaks',
              },
            },
            stops: [],
            plan_token: 'review-token',
          });
        if (path.endsWith('/unload-model')) return send({ state: 'QUEUED' });
        if (path.endsWith('/load-model')) {
          const job = {
            id: `job-${++fixture.jobCounter}`,
            revision: 1,
            name: 'Load model',
            state: 'RUNNING',
            deployment_id: path.split('/').at(-2),
            created_at: fixture.host.ts,
          };
          fixture.registry.jobs.push(job);
          return send(job);
        }
        if (path.endsWith('/start')) {
          fixture.registry.jobs.push({
            id: `job-${++fixture.jobCounter}`,
            revision: 1,
            name: 'Start deployment',
            state: 'QUEUED',
            deployment_id: path.split('/').at(-2),
            created_at: fixture.host.ts,
          });
          return send({ state: 'QUEUED' });
        }
        if (
          /^\/api\/deployment-sets\/[^/]+\/members\/[^/]+\/remove$/.test(path)
        ) {
          const [, , , poolId, , memberId] = path.split('/');
          const group = fixture.sets.find((g) => g.id === poolId);
          if (!group) return send({ error: 'Not found' }, 404);
          fixture.sets = fixture.sets.map((g) =>
            g.id === poolId
              ? {
                  ...g,
                  revision: g.revision + 1,
                  member_ids: g.member_ids.filter((id) => id !== memberId),
                  members: g.members.filter((m) => m.id !== memberId),
                }
              : g,
          );
          fixture.registry.deployments = fixture.registry.deployments.filter(
            (d) => d.id !== memberId,
          );
          return send({ ...group, revision: group.revision + 1 });
        }
        if (/^\/api\/deployment-sets\/[^/]+\/delete$/.test(path)) {
          const poolId = path.split('/')[3];
          const group = fixture.sets.find((g) => g.id === poolId);
          if (!group) return send({ error: 'Not found' }, 404);
          fixture.sets = fixture.sets.filter((g) => g.id !== poolId);
          fixture.registry.deployments = fixture.registry.deployments.filter(
            (d) => !group.member_ids.includes(d.id),
          );
          return send({
            deleted: group.name,
            members: group.members.map((m) => m.name),
          });
        }
        if (/\/(stop|enabled)$/.test(path)) return send({ state: 'QUEUED' });
        if (path === '/api/downloads') {
          fixture.registry.jobs.push({
            id: `job-${++fixture.jobCounter}`,
            revision: 1,
            name: `Download ${b.repo} · ${b.filename}`,
            state: 'QUEUED',
            operation: 'download',
            repo: b.repo,
            filename: b.filename,
            created_at: fixture.host.ts,
          });
          return send({ state: 'QUEUED' });
        }
        if (path === '/api/models/local') {
          fixture.registry.jobs.push({
            id: `job-${++fixture.jobCounter}`,
            revision: 1,
            name: 'Add local model',
            state: 'QUEUED',
            operation: 'local-model',
            created_at: fixture.host.ts,
          });
          return send({ state: 'QUEUED' });
        }
        if (path === '/api/backup')
          return send({ path: '/fixtures/backup.sqlite' });
        if (path === '/api/settings') return send(body);
        if (path === '/api/catalog/hf')
          return send([
            {
              id: 'fixture/model',
              downloads: 100,
              gated: fixture.gatedRepository ?? null,
              tags: ['gguf'],
            },
          ]);
        if (path === '/api/catalog/hf/revisions')
          return send([{ name: 'main', kind: 'branch' }]);
        if (path === '/api/catalog/hf/files')
          return send({
            revision: 'fixture-commit',
            files: [
              { name: 'model-7B-Q4_K_M.gguf', size: 4 * 1024 ** 3 },
              { name: 'model-7B-Q8_0.gguf', size: 8 * 1024 ** 3 },
            ],
          });
        if (path === '/api/downloads/manifest') {
          const rev = b.revision || 'main';
          const manifest = {
            repo: b.repo || 'fixture/model',
            revision: rev,
            gated: fixture.gatedRepository,
            likes: 1150,
            downloads: 410000,
            pipeline_tag: 'image-text-to-text',
            files: [
              {
                name: 'model-7B-Q4_K_M-00001-of-00002.gguf',
                size: 4 * 1024 ** 3,
                status: 'downloaded',
              },
              {
                name: 'model-7B-Q4_K_M-00002-of-00002.gguf',
                size: 4 * 1024 ** 3,
                status: 'not_downloaded',
              },
              {
                name: 'model-7B.safetensors',
                size: 8 * 1024 ** 3,
                status: 'failed',
              },
              {
                name: 'model-7B.projector.safetensors',
                size: 100 * 1024 ** 2,
                status: 'downloading',
              },
              { name: 'config.json', size: 1024, status: 'downloaded' },
              { name: 'tokenizer.model', size: 2048, status: 'not_downloaded' },
            ],
            groups: [
              {
                id: 'gguf-7B-Q4_K_M-2',
                name: 'model-7B-Q4_K_M',
                kind: 'gguf_split',
                required: [
                  'model-7B-Q4_K_M-00001-of-00002.gguf',
                  'model-7B-Q4_K_M-00002-of-00002.gguf',
                ],
                complete: false,
                local_status: {
                  'model-7B-Q4_K_M-00001-of-00002.gguf': 'downloaded',
                  'model-7B-Q4_K_M-00002-of-00002.gguf': 'not_downloaded',
                },
                downloaded_count: 1,
                failed_count: 0,
                downloading_count: 0,
              },
              {
                id: 'bundle-model-weights',
                name: 'Model weights',
                kind: 'safetensors',
                required: ['model-7B.safetensors'],
                complete: true,
                local_status: { 'model-7B.safetensors': 'failed' },
                downloaded_count: 0,
                failed_count: 1,
                downloading_count: 0,
              },
              {
                id: 'model-7B.projector.safetensors',
                name: 'model-7B.projector.safetensors',
                kind: 'companion',
                required: ['model-7B.projector.safetensors'],
                complete: true,
                local_status: {
                  'model-7B.projector.safetensors': 'downloading',
                },
                downloaded_count: 0,
                failed_count: 0,
                downloading_count: 1,
              },
              {
                id: 'config.json',
                name: 'config.json',
                kind: 'standalone',
                required: ['config.json'],
                complete: true,
                local_status: { 'config.json': 'downloaded' },
                downloaded_count: 1,
                failed_count: 0,
                downloading_count: 0,
              },
              {
                id: 'tokenizer.model',
                name: 'tokenizer.model',
                kind: 'standalone',
                required: ['tokenizer.model'],
                complete: true,
                local_status: { 'tokenizer.model': 'not_downloaded' },
                downloaded_count: 0,
                failed_count: 0,
                downloading_count: 0,
              },
            ],
          };
          if (manifest.repo === 'fixture/fit-estimates') {
            const files = [
              { name: 'fixture-Q4_0.gguf', size: 6 * 1024 ** 3 },
              { name: 'fixture-Q6_K.gguf', size: 14 * 1024 ** 3 },
              { name: 'fixture-Q8_0.gguf', size: 40 * 1024 ** 3 },
              { name: 'mmproj-F16.gguf', size: 1024 ** 3 },
              { name: 'dflash-fixture-Q8_0.gguf', size: 229 * 1024 ** 2 },
            ].map((file) => ({ ...file, status: 'not_downloaded' }));
            return send({
              ...manifest,
              files,
              groups: files.map(({ name }) => ({
                name,
                id: name,
                kind: 'standalone',
                required: [name],
                complete: true,
                local_status: { [name]: 'not_downloaded' },
                downloaded_count: 0,
                failed_count: 0,
                downloading_count: 0,
              })),
            });
          }
          if (manifest.repo === 'fixture/matching-downloads') {
            const q8 = 'MTP/mtp-fixture-Q8_0.gguf';
            const root = 'mtp-fixture.gguf';
            const other = 'mtp-different.gguf';
            const sameHash = 'a'.repeat(64);
            const files = [
              { name: q8, size: 1024, sha256: sameHash, status: 'downloaded' },
              {
                name: root,
                size: 1024,
                sha256: sameHash,
                status: 'not_downloaded',
                available_locally: true,
              },
              {
                name: other,
                size: 1024,
                sha256: 'b'.repeat(64),
                status: 'not_downloaded',
              },
            ];
            return send({
              ...manifest,
              files,
              groups: files.map(({ name, status }) => ({
                name,
                id: name,
                kind: 'companion',
                required: [name],
                complete: true,
                local_status: { [name]: status },
                downloaded_count: status === 'downloaded' ? 1 : 0,
                failed_count: 0,
                downloading_count: 0,
              })),
            });
          }
          if (
            ['fixture/folders', 'fixture/long-folders'].includes(manifest.repo)
          ) {
            const names = [
              '.gitattributes',
              'README.md',
              'config.json',
              'decoders/dong/config.json',
              'decoders/dong/model.safetensors',
              'decoders/other/config.json',
              'mtp/mtp-fixture-Q8_0.gguf',
              'tokenizer-compat/tokenizer.json',
            ];
            if (manifest.repo === 'fixture/long-folders') {
              names.push(
                ...Array.from({ length: 50 }, (_, i) => 'extra-' + i + '.md'),
              );
            }
            const files = names.map((name) => ({
              name,
              size: 1024,
              status: 'not_downloaded',
            }));
            const groups = names.map((name) => ({
              id: name,
              name,
              kind: 'standalone',
              required: [name],
              complete: true,
              local_status: { [name]: 'not_downloaded' },
              downloaded_count: 0,
              failed_count: 0,
              downloading_count: 0,
            }));
            return send({ ...manifest, groups, files });
          }
          return send(manifest);
        }
        if (path === '/api/catalog/hf/readme') {
          const params = new URLSearchParams(url.search);
          const repo = params.get('repo') || 'fixture/model';
          const revision = params.get('revision') || 'main';
          return send({
            repo,
            revision,
            content: `# Example Model\n\nA small fixture model used only by tests.\n\n## Usage\n\nRun it with \`menagerie\`.\n`,
          });
        }
        if (path === '/api/downloads/files') {
          const job = {
            id: `job-${++fixture.jobCounter}`,
            revision: 1,
            name: 'Download files from ' + (b.repo || ''),
            state: fixture.downloadFailure ? 'FAILED' : 'QUEUED',
            operation: 'download_files',
            repo: b.repo,
            created_at: fixture.host.ts,
            ...(fixture.downloadFailure
              ? { error: fixture.downloadFailure, progress: 'Download failed' }
              : {}),
          };
          fixture.registry.jobs.push(job);
          return send(job);
        }
        const appearance = path.match(
          /^\/api\/deployments\/([^/]+)\/appearance$/,
        );
        if (appearance) {
          const deployment = fixture.registry.deployments.find(
            (row) => row.id === appearance[1],
          );
          if (!deployment) return send({ error: 'Unknown deployment' }, 404);
          const settings = body as {
            icon: string | null;
            icon_color: string | null;
            revision: number;
          };
          if (settings.revision !== (deployment.appearance_revision ?? 0))
            return send(
              { error: 'Revision changed; refresh before saving' },
              409,
            );
          deployment.icon = settings.icon;
          deployment.icon_color = settings.icon ? settings.icon_color : null;
          deployment.appearance_revision = settings.revision + 1;
          return send({
            id: deployment.id,
            icon: deployment.icon,
            icon_color: deployment.icon_color,
            revision: deployment.appearance_revision,
          });
        }
        if (path === '/api/deployments/alias/suggest') {
          const params = new URLSearchParams(url.search);
          const name = params.get('name') || '';
          const slug = name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48);
          return send({ alias: slug, base: slug, mode: 'generated' });
        }
        fixture.unexpected.push(`${request.method()} ${path}`);
        return send({ error: 'Unmocked route: ' + path }, 500);
      });
      await use(fixture);
      expect(
        fixture.unexpected,
        'Every API request must be intercepted explicitly',
      ).toEqual([]);
      expect(fixture.errors, 'No React/browser errors').toEqual([]);
    },
    { auto: true },
  ],
});
export { expect };

export async function navigate(page: Page, name: string) {
  const link = page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name, exact: true });
  if (!(await link.isVisible()))
    await page.getByRole('button', { name: 'Toggle Sidebar' }).click();
  await link.click();
  // Wait for the Sheet's exit animation before testing the revealed page.
  await expect(page.locator('[data-mobile="true"]')).toBeHidden();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
}

export async function chooseDiscoverVariant(page: Page) {
  const files = page
    .getByRole('group', { name: 'Model detail sections' })
    .getByRole('button', { name: 'Files', exact: true });
  if (!page.url().includes('/models/repo/')) {
    await page.locator('.discover-result').first().click();
    await files.click();
  }
  await page
    .getByRole('button', { name: 'Choose variant', exact: true })
    .click();
}
