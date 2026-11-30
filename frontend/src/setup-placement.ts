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
  const pools = serving.filter(
    (p) =>
      p.multi_model &&
      p.engine_pool !== false &&
      p.enabled &&
      !p.changes_pending &&
      engines.some((r) => r.id === p.runtime_id) &&
      ['STOPPED', 'DISABLED'].includes(p.state),
  );
  const ports = new Set(serving.map((p) => p.port));
  let port = 8120;
  while (port <= 65535 && ports.has(port)) port++;
  return {
    engines,
    pools,
    // Multiple possible owners require an explicit choice, not list-order magic.
    placement:
      pools.length === 1 ? `pool:${pools[0].id}` : pools.length ? '' : 'new',
    runtimeId: engines.length === 1 ? engines[0].id : '',
    port: port <= 65535 ? port : undefined,
  };
}
