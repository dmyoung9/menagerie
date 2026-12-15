import type { OperationEvent } from '../types';

// Decoded API data consists of plain records, arrays and scalars. Avoid
// materializing two full JSON strings on the render path for each poll.
export function samePayload(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  // Treat unusually deep metadata as changed rather than risk stack overflow.
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || depth >= 64)
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => samePayload(item, b[i], depth + 1));
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) &&
        samePayload(left[key], right[key], depth + 1),
    )
  );
}

export const liveEventLimit = 200;

// EventSource can keep delivering while a background tab has no animation
// frames. Preserve refresh signals even when their event leaves the live tail.
export function operationBatch() {
  let events: OperationEvent[] = [];
  let status = false;
  let jobs = false;
  return {
    push(event: OperationEvent) {
      status ||= event.kind === 'state' || event.kind === 'deployment';
      jobs ||= event.kind === 'job';
      if (events.length === liveEventLimit) events.shift();
      events.push(event);
    },
    drain() {
      const batch = { events: events.reverse(), status, jobs };
      events = [];
      status = jobs = false;
      return batch;
    },
  };
}
