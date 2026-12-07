import { nullable, object, string } from '@/decode';
import { api } from '@/ui';

const pickedPath = object<{ path: string | null }>({ path: nullable(string) });

export function localModelPickerAvailable() {
  return (
    window.location.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)
  );
}

export async function pickLocalModel(signal: AbortSignal) {
  const endpoint = '/api/models/local/pick?kind=model';
  return pickedPath(await api(endpoint, {}, signal), endpoint).path;
}
