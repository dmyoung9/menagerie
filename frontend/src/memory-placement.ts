import type { Deployment, JsonValue } from './types';

type PlacementDevice = {
  kind: 'device' | 'host';
  name?: string;
  weightsBytes?: number;
  contextBytes?: number;
  computeBytes?: number;
};

export type MemoryPlacement = {
  devices: PlacementDevice[];
  contextTokens?: number;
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
