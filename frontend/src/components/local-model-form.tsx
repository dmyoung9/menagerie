import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/ui';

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
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && path) onSubmit();
      }}
    >
      <Field
        label="Path on the Menagerie host"
        hint="GGUF file or Safetensors model folder. The files stay where they are; nothing is uploaded."
      >
        <Input
          required
          placeholder="/path/to/model.gguf"
          value={path}
          onChange={(event) => onPath(event.target.value)}
        />
      </Field>
      <div className="dialog-actions">
        <Button type="submit" disabled={busy || !path}>
          Add from File
        </Button>
      </div>
    </form>
  );
}
