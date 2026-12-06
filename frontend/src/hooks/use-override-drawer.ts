import { useRef, useState } from 'react';

export function useOverrideDrawer() {
  const [panel, setPanel] = useState<{
    key: string | null;
    fromPicker: boolean;
  } | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const add = useRef<HTMLButtonElement | null>(null);
  return {
    panel,
    setPanel,
    trigger,
    add,
    openPicker: (button: HTMLButtonElement) => {
      trigger.current = button;
      setPanel({ key: null, fromPicker: true });
    },
    edit: (key: string, button: HTMLButtonElement) => {
      trigger.current = button;
      setPanel({ key, fromPicker: false });
    },
  };
}
