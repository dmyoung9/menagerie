import type { Deployment, JsonValue } from './types';

type PlacementDevice = {
  kind: 'device' | 'host';
  name?: string;
  weightsBytes?: number;
  contextBytes?: number;
  computeBytes?: number;
  mappedWeightsBytes?: number;
  kvBytes?: number;
  pinnedComputeBytes?: number;
  draftKvBytes?: number;
  draftComputeBytes?: number;
  pinnedDraftComputeBytes?: number;
  projectorComputeBytes?: number;
};

export type MemoryPlacement = {
  devices: PlacementDevice[];
  contextTokens?: number;
  layers?: { gpu: number; total: number };
};

function record(value: JsonValue | undefined) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

function bytes(value: JsonValue | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function measuredMemoryPlacement(
  observation: Deployment['runtime_observation'],
): MemoryPlacement | undefined {
  // A fitting probe can report estimates even if the child is still unloaded.
  // A sleeping child has released residency; its last allocation isn't live.
  if (observation?.residency !== 'resident') return undefined;
  const prism = record(observation.placement);
  if (Array.isArray(prism?.devices)) {
    const devices = prism.devices.flatMap((value): PlacementDevice[] => {
      const d = record(value);
      if (d?.kind !== 'device' && d?.kind !== 'host') return [];
      const allocations = {
        weightsBytes: bytes(d.model),
        mappedWeightsBytes: bytes(d.mapped_model),
        kvBytes: bytes(d.kv),
        computeBytes: bytes(d.compute),
        pinnedComputeBytes: bytes(d.pinned_compute),
        draftKvBytes: bytes(d.draft_kv),
        draftComputeBytes: bytes(d.draft_compute),
        pinnedDraftComputeBytes: bytes(d.pinned_draft_compute),
        projectorComputeBytes: bytes(d.projector_compute),
      };
      if (Object.values(allocations).every((v) => v === undefined)) return [];
      return [
        {
          kind: d.kind,
          name: typeof d.name === 'string' ? d.name : undefined,
          ...allocations,
        },
      ];
    });
    if (devices.length) {
      const gpu = bytes(prism.gpu_layers);
      const total = bytes(prism.total_layers);
      return {
        devices,
        contextTokens: bytes(prism.n_ctx),
        layers:
          gpu !== undefined && total && gpu <= total
            ? { gpu, total }
            : undefined,
      };
    }
  }
  const memory = record(observation.memory);
  if (memory?.status !== 'measured') return undefined;
  const effective = record(memory.effective);
  if (!Array.isArray(effective?.devices)) return undefined;

  const devices = effective.devices.flatMap((value): PlacementDevice[] => {
    const device = record(value);
    if (device?.kind !== 'device' && device?.kind !== 'host') return [];
    const weightsBytes = bytes(device.model);
    const contextBytes = bytes(device.context);
    const computeBytes = bytes(device.compute);
    if (
      weightsBytes === undefined &&
      contextBytes === undefined &&
      computeBytes === undefined
    )
      return [];
    return [
      {
        kind: device.kind,
        name: typeof device.name === 'string' ? device.name : undefined,
        weightsBytes,
        contextBytes,
        computeBytes,
      },
    ];
  });

  if (!devices.length) return undefined;
  return { devices, contextTokens: bytes(effective.n_ctx) };
}

export function measuredModelVramMib(
  observation: Deployment['runtime_observation'],
) {
  // Shared router process totals are not model allocations.
  const allocations = measuredMemoryPlacement(observation)
    ?.devices.filter((device) => device.kind === 'device')
    .flatMap((device) => [
      device.weightsBytes,
      device.contextBytes,
      device.computeBytes,
      device.kvBytes,
      device.draftKvBytes,
      device.draftComputeBytes,
      device.projectorComputeBytes,
    ])
    .filter((value) => value !== undefined);
  return allocations?.length
    ? allocations.reduce((total, value) => total + value, 0) / 1024 ** 2
    : undefined;
}
