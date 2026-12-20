import type { Deployment, ServingDeployment } from './types/index.ts';

export function runtimeOwner(model: Deployment, units: ServingDeployment[]) {
  return units.find(
    (unit) =>
      unit.multi_model &&
      (unit.id === model.unit_id || unit.member_ids.includes(model.id)),
  );
}

export const clientModelId = (
  model: Pick<Deployment, 'alias' | 'active_alias'>,
) => model.active_alias || model.alias;

export function deploymentPresentation(
  model: Deployment,
  owner?: ServingDeployment,
) {
  const shared = Boolean(
    owner?.multi_model || (model.unit_id && model.unit_id !== model.id),
  );
  const runtimeDisabled = owner?.enabled === false;
  const published =
    model.enabled && !runtimeDisabled && model.lifecycle?.serving === true;
  const transition =
    ['VALIDATING', 'QUEUED', 'STARTING', 'LOADING', 'STOPPING'].includes(
      model.state,
    ) ||
    model.runtime_observation?.residency === 'loading' ||
    model.draining === true ||
    owner?.draining === true;
  const failed = ['FAILED', 'ERROR'].includes(model.state);
  const observation = model.runtime_observation?.residency;
  const pooled = owner?.engine_pool ?? model.engine_pool;
  const noResidentWeights = !observation || observation === 'unloaded';
  let memory: string;
  if (model.draining || owner?.draining) memory = 'Waiting to unload';
  else if (model.state === 'STOPPING') memory = 'Unloading';
  else if (failed) memory = 'Load failed';
  else if (
    pooled &&
    model.router_start_target !== true &&
    transition &&
    noResidentWeights
  )
    memory = 'Unloaded';
  else if (
    transition ||
    (model.router_start_target === true && noResidentWeights)
  )
    memory = 'Loading';
  else if (['STOPPED', 'DISABLED'].includes(model.state)) memory = 'Unloaded';
  else if (
    observation === 'resident' ||
    (!observation && !pooled && model.state === 'READY')
  )
    memory = 'Loaded';
  else if (observation === 'sleeping') memory = 'Sleeping';
  else if (observation === 'unloaded') memory = 'Unloaded';
  else memory = 'Not reported';

  const onDemand = (owner?.residency ?? model.residency) === 'on-demand';
  const clientLabel = !model.enabled
    ? 'Disabled'
    : runtimeDisabled
      ? 'Runtime disabled'
      : published
        ? 'Listed'
        : memory === 'Unloaded' && !onDemand
          ? 'Needs loading'
          : 'Not listed';
  const clientHint =
    published && memory === 'Unloaded' && onDemand
      ? 'Loads on request'
      : undefined;
  const changePending = model.changes_pending || owner?.changes_pending;
  return {
    published,
    clientLabel,
    clientHint,
    memory,
    shared,
    canLoad:
      model.enabled &&
      !runtimeDisabled &&
      !changePending &&
      !transition &&
      model.member_availability !== false &&
      memory !== 'Loaded' &&
      memory !== 'Loading',
    canUnloadModel:
      pooled === true &&
      model.state === 'READY' &&
      !transition &&
      (memory === 'Loaded' || memory === 'Sleeping'),
    canToggle: !changePending && model.member_availability !== false,
  };
}
