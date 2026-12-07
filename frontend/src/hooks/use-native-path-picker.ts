import { useEffect, useRef, useState } from 'react';
import { nullable, object, string } from '@/decode';
import { api } from '@/ui';

const pickedPath = object<{ path: string | null }>({ path: nullable(string) });
export type PickerKind = 'file' | 'directory' | 'companion' | 'executable';

export function useNativePathPicker() {
  const request = useRef<AbortController | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const local =
    window.location.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
  useEffect(() => () => request.current?.abort(), []);

  async function pick(
    kind: PickerKind,
    selected: (path: string) => void,
    modelId?: string,
  ) {
    if (!local || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPicking(true);
    setError('');
    try {
      const query = new URLSearchParams({ kind });
      if (kind === 'companion' && modelId) query.set('model_id', modelId);
      const endpoint = '/api/models/local/pick?' + query.toString();
      const result = pickedPath(
        await api(endpoint, {}, controller.signal),
        endpoint,
      );
      if (result.path !== null && !controller.signal.aborted)
        selected(result.path);
    } catch (err) {
      if (!controller.signal.aborted)
        setError(
          err instanceof Error
            ? err.message
            : 'Could not open the system picker.',
        );
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPicking(false);
    }
  }
  return { error, local, pick, picking };
}
