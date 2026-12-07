import { useEffect, useRef, useState } from 'react';
import { FolderOpen } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function TemplateFileInput({
  onText,
  disabled,
}: {
  onText: (text: string) => void;
  disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  useEffect(
    () => () => {
      revision.current += 1;
    },
    [],
  );

  async function read(file: File) {
    const id = ++revision.current;
    setError('');
    setReading(true);
    try {
      if (!/\.(jinja2?|j2)$/i.test(file.name) || file.size > 4 * 1024 * 1024)
        throw new Error('Choose a Jinja template file up to 4 MiB.');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(
        await file.arrayBuffer(),
      );
      if (text.includes('\0'))
        throw new Error('Choose a plain-text Jinja template.');
      if (id === revision.current) onText(text);
    } catch (failure) {
      if (id === revision.current)
        setError(
          failure instanceof Error
            ? failure.message
            : 'Could not read this template.',
        );
    } finally {
      if (id === revision.current) setReading(false);
    }
  }

  return (
    <div className="mb-2">
      <input
        ref={input}
        type="file"
        accept=".jinja,.jinja2,.j2"
        aria-label="Jinja template file"
        className="hidden"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void read(file);
        }}
      />
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={disabled || reading}
        onClick={() => input.current?.click()}
      >
        <FolderOpen data-icon="inline-start" />
        {reading ? 'Reading file…' : 'Open Jinja file'}
      </Button>
      <p className="text-sm text-muted-foreground">
        Loads text into the editor. Nothing is sent until you save.
      </p>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </div>
  );
}
