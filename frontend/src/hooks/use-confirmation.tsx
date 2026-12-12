import { useEffect, useRef, useState } from 'react';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog';

type Choice = { label: string; actionLabel: string; onChoose: () => void };
type Options = { title?: string; cancel?: string; choice?: Choice };

export function useConfirmation() {
  const [description, setDescription] = useState('');
  const [label, setLabel] = useState('Continue');
  const [labels, setLabels] = useState<Options>({});
  const [checked, setChecked] = useState(false);
  const pending = useRef<((accepted: boolean) => void) | null>(null);
  useEffect(() => () => pending.current?.(false), []);
  const finish = (accepted: boolean) => {
    if (accepted && checked) labels.choice?.onChoose();
    pending.current?.(accepted);
    pending.current = null;
    setDescription('');
  };
  const confirm = (
    message: string,
    actionLabel = 'Continue',
    options: Options = {},
  ) =>
    new Promise<boolean>((resolve) => {
      pending.current?.(false);
      pending.current = resolve;
      setChecked(false);
      setDescription(message);
      setLabel(actionLabel);
      setLabels(options);
    });
  const confirmation = (
    <AlertDialog
      open={!!description}
      onOpenChange={(open) => {
        if (!open) finish(false);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {labels.title ?? 'Confirm change'}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {labels.choice && (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            {labels.choice.label}
          </label>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => finish(false)}>
            {labels.cancel ?? 'Cancel'}
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => finish(true)}>
            {checked && labels.choice ? labels.choice.actionLabel : label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
  return { confirm, confirmation };
}
