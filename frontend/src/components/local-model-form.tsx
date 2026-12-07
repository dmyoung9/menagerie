import { File, FolderOpen } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/ui';
import { useNativePathPicker } from '@/hooks/use-native-path-picker';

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
  const { error, local, pick, picking } = useNativePathPicker();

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
            onClick={() => void pick('file', onPath)}
            disabled={busy || picking}
          >
            <File data-icon="inline-start" />
            Browse GGUF files
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => void pick('directory', onPath)}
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
