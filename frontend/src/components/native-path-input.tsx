import { useEffect, useRef } from 'react';
import { FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Field } from '@/ui';
import {
  useNativePathPicker,
  type PickerKind,
} from '@/hooks/use-native-path-picker';

export function NativePathInput({
  label,
  browseLabel,
  kind,
  modelId,
  value,
  change,
  placeholder,
  required = false,
  disabled = false,
}: {
  label: string;
  browseLabel: string;
  kind: PickerKind;
  modelId?: string;
  value: string;
  change: (path: string) => void;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const { error, local, pick, picking } = useNativePathPicker();
  const update = useRef(change);
  useEffect(() => {
    update.current = change;
  }, [change]);
  return (
    <Field
      label={label}
      hint={
        !local
          ? 'Enter a path on the Menagerie host, not on this browser’s device.'
          : undefined
      }
    >
      <Input
        aria-label={label}
        value={value}
        onChange={(event) => change(event.target.value)}
        placeholder={placeholder}
        required={required}
        disabled={disabled || picking}
      />
      {local && (
        <div className="mt-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={browseLabel}
            aria-busy={picking}
            onClick={() =>
              void pick(kind, (path) => update.current(path), modelId)
            }
            disabled={disabled || picking}
          >
            <FolderOpen data-icon="inline-start" />
            {picking ? 'Waiting for picker…' : 'Browse'}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </Field>
  );
}
