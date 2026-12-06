import { useEffect, useRef, useState } from 'react';
import { File, FolderOpen } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, Field } from '@/ui';
import { nullable, object, string } from '@/decode';

const pickedPath = object<{ path: string | null }>({ path: nullable(string) });

export function LocalModelForm({
  path,
  onPath,
  onSubmit,
  busy,
}: {
  path: string;
  onPath: (path: string) => void;
  onSubmit: () => void;
  busy: boolean;
}) {
  const request = useRef<AbortController | null>(null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(
    window.location.hostname,
  );
  useEffect(() => () => request.current?.abort(), []);

  async function pick(kind: 'file' | 'directory') {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPicking(true);
    setError('');
    try {
      const endpoint = '/api/models/local/pick?kind=' + kind;
      const result = pickedPath(
        await api(endpoint, {}, controller.signal),
        endpoint,
      );
      if (result.path !== null && !controller.signal.aborted)
        onPath(result.path);
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(
          err instanceof Error
            ? err.message
            : 'Could not open the system picker.',
        );
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPicking(false);
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !picking && path) onSubmit();
      }}
    >
      {local && (
        <div className="mb-4 flex flex-wrap gap-2">
          <Button
            type="button"
            onClick={() => void pick('file')}
            disabled={busy || picking}
          >
            <File data-icon="inline-start" />
            Browse GGUF files
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void pick('directory')}
            disabled={busy || picking}
          >
            <FolderOpen data-icon="inline-start" />
            Browse Safetensors folders
          </Button>
          {picking && (
            <p
              className="basis-full text-sm text-muted-foreground"
              role="status"
            >
              Waiting for the system picker…
            </p>
          )}
        </div>
      )}
      {error && (
        <Alert variant="destructive" className="mb-4" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Field
        label="Path on the Menagerie host"
        hint="GGUF file or Safetensors model folder. The files stay where they are; nothing is uploaded."
      >
        <Input
          required
          disabled={picking}
          placeholder="/path/to/model.gguf"
          value={path}
          onChange={(event) => onPath(event.target.value)}
        />
      </Field>
      <div className="dialog-actions">
        <Button type="submit" disabled={busy || picking || !path}>
          Add from File
        </Button>
      </div>
    </form>
  );
}
