import { useRef, useState } from 'react';
import type { SetupEvidence } from '@/components/setup-suggest';
import type { SetupKey, SetupHint, setupResult } from '@/setup-suggestions';

type SetupValue = number | string;
export type SetupBinding = {
  label: string;
  current?: SetupValue | null;
  // Transforms a cited hint into a value actually supported by this editor.
  resolve: (value: SetupValue) => SetupValue | undefined;
  display?: (value: SetupValue) => string;
  // Some fields (e.g., an existing engine change) must use their separate validated flow.
  advisory?: boolean;
  reason?: string;
};
export type SetupBindings = Partial<Record<SetupKey, SetupBinding>>;
type AppliedHint = {
  hint: SetupHint;
  value: SetupValue;
  state: 'applied' | 'alternative';
};
type Hints = Partial<Record<SetupKey, AppliedHint>>;
type Values = Partial<Record<SetupKey, SetupValue>>;

export function useDraftSuggestions(
  scope: string,
  bindings: SetupBindings,
  commit: (values: Values) => void,
) {
  const touched = useRef<{ scope: string; keys: Set<SetupKey> }>({
    scope,
    keys: new Set(),
  });
  const [snapshot, setSnapshot] = useState<{ scope: string; hints: Hints }>({
    scope,
    hints: {},
  });
  const active = snapshot.scope === scope ? snapshot.hints : {};
  const reset = () => {
    touched.current = { scope, keys: new Set() };
    setSnapshot({ scope, hints: {} });
  };
  const mark = (key: SetupKey) => {
    if (touched.current.scope !== scope)
      touched.current = { scope, keys: new Set() };
    touched.current.keys.add(key);
    setSnapshot((previous) => {
      if (previous.scope !== scope || !previous.hints[key]) return previous;
      const next = { ...previous.hints };
      delete next[key];
      return { scope, hints: next };
    });
  };
  const apply = (result: ReturnType<typeof setupResult>) => {
    const writes: Values = {};
    const next: Hints = {};
    let alternatives = 0;
    for (const hint of result.hints) {
      const binding = bindings[hint.key];
      const value = binding?.resolve(hint.value);
      if (!binding || value === undefined) continue;
      const current = binding.current;
      const explicit =
        touched.current.scope === scope && touched.current.keys.has(hint.key);
      const old = active[hint.key];
      const owned =
        old?.state === 'applied' && old.value === current && !explicit;
      if (current === value && !owned) continue;
      if (
        binding.advisory ||
        explicit ||
        (current !== undefined && current !== null && current !== '' && !owned)
      ) {
        next[hint.key] = { hint, value, state: 'alternative' };
        alternatives++;
      } else {
        next[hint.key] = { hint, value, state: 'applied' };
        writes[hint.key] = value;
      }
    }
    setSnapshot({ scope, hints: next });
    if (Object.keys(writes).length) commit(writes);
    const count = Object.keys(writes).length;
    if (count)
      return `Suggested ${count} setting${count === 1 ? '' : 's'}. Your edits were kept. Nothing was saved.`;
    return alternatives
      ? 'Your settings were kept. Alternatives are shown beside the fields.'
      : 'No new supported settings were suggested. You can still configure manually.';
  };
  const field = (key: SetupKey) => {
    const hint = active[key],
      binding = bindings[key];
    // Defer visual updates until the control's own React change handler
    // has received the native input event and preserved the typed value.
    const basic = { edit: () => queueMicrotask(() => mark(key)) };
    if (!hint || !binding) return basic;
    const show = binding.display ?? String;
    if (hint.state === 'applied' && binding.current !== hint.value)
      return basic;
    if (hint.state === 'alternative' && binding.current === hint.value)
      return basic;
    const item: SetupEvidence = {
      label: binding.label,
      suggestion: show(hint.value),
      hint: hint.hint,
      reason: binding.reason,
      ...(hint.state === 'alternative'
        ? {
            kept:
              binding.current === undefined || binding.current === null
                ? ''
                : show(binding.current),
          }
        : {}),
    };
    return {
      ...basic,
      item,
      applied: hint.state === 'applied',
      use:
        hint.state !== 'alternative' || binding.advisory
          ? undefined
          : () => {
              if (touched.current.scope === scope)
                touched.current.keys.delete(key);
              setSnapshot({
                scope,
                hints: { ...active, [key]: { ...hint, state: 'applied' } },
              });
              commit({ [key]: hint.value });
            },
    };
  };
  return { apply, field, mark, reset };
}
