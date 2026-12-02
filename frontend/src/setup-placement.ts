import type { Runtime, ServingDeployment } from './types';

// Suggest configuration only. Saving and launch validation remain authoritative;
// visiting setup must never create a pool, install an engine, or stop a runtime.
export function setupPlacement(
  format: string | undefined,
  runtimes: Runtime[],
  serving: ServingDeployment[],
) {
  const engines = runtimes.filter(
    (r) =>
      r.execution_kind === 'native' &&
      r.engine === 'llama.cpp' &&
      r.capabilities?.flags?.includes('models-preset') &&
      (!format || r.capabilities?.formats?.includes(format)),
  );
  const compatible = serving.filter(
    (p) =>
      p.multi_model &&
      p.engine_pool !== false &&
      p.enabled &&
      !p.changes_pending &&
      engines.some((r) => r.id === p.runtime_id),
  );
  const pools = compatible.filter((p) =>
    ['STOPPED', 'DISABLED'].includes(p.state),
  );
  const running = compatible.filter((p) =>
    ['STARTING', 'LOADING', 'READY', 'DEGRADED', 'STOPPING'].includes(p.state),
  );
  // Reuse without asking when owners agree on engine, device and policy.
  // Don't silently choose different hardware or behavior for the user.
  const assignment = (p: ServingDeployment) =>
    JSON.stringify([
      p.runtime_id,
      p.gpu ?? null,
      p.residency ?? 'on-demand',
      p.allow_eviction ?? false,
      p.priority ?? 50,
      p.idle_timeout ?? 300,
      p.queue_timeout ?? 300,
    ]);
  const recommended =
    pools.length && new Set(pools.map(assignment)).size === 1
      ? [...pools].sort(
          (a, b) =>
            b.member_ids.length - a.member_ids.length ||
            (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
        )[0]
      : undefined;
  const ports = new Set(serving.map((p) => p.port));
  let port = 8120;
  while (port <= 65535 && ports.has(port)) port++;
  return {
    engines,
    pools,
    running,
    placement: recommended
      ? `pool:${recommended.id}`
      : pools.length || running.length
        ? ''
        : 'new',
    runtimeId: engines.length === 1 ? engines[0].id : '',
    port: port <= 65535 ? port : undefined,
  };
}
