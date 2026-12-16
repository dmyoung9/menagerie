import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
  DialogFooter,
} from '@/components/ui/dialog';
import { Field, FieldLabel, FieldError } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { parsePortableLink } from '@/share-links';
import { go } from '@/navigation';

export function OpenSharedLink() {
  const [open, setOpen] = useState(false);
  const [invalid, setInvalid] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setInvalid(false);
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>
        Open shared link
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Open shared link</DialogTitle>
          <DialogDescription>
            Review a model or deployment here. Nothing is installed
            automatically.
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            const link = new FormData(event.currentTarget).get('link');
            const target =
              typeof link === 'string' && parsePortableLink(link.trim());
            if (!target) return setInvalid(true);
            setOpen(false);
            go(target.path);
          }}
        >
          <Field data-invalid={invalid}>
            <FieldLabel htmlFor="shared-link">Menagerie link</FieldLabel>
            <Input
              id="shared-link"
              name="link"
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste an HTTPS or menagerie:// link"
              aria-invalid={invalid}
              aria-describedby={invalid ? 'link-error' : undefined}
              onChange={() => setInvalid(false)}
            />
            {invalid && (
              <FieldError id="link-error">
                Paste a complete Menagerie model or deployment link.
              </FieldError>
            )}
          </Field>
          <DialogFooter>
            <Button type="submit">Review</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
