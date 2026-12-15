import { useRef, useState } from 'react';
import type { SetupEvidence } from '@/components/setup-suggest';
import {
  samplingKeys,
  type PublishedSetupProfile,
  type SetupKey,
  type SetupHint,
  type setupResult,
} from '@/setup-suggestions';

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
  preset?: string;
  previous?: AppliedHint;
};
type Hints = Partial<Record<SetupKey, AppliedHint>>;
// An explicit undefined in a patch restores an omitted override, rather than
// making up a value for the engine's default.
type Values = Partial<Record<SetupKey, SetupValue | undefined>>;
type Snapshot = { scope: string; hints: Hints; preset?: string };
const presetKeys = new Set<SetupKey>(samplingKeys);
const populated = (value: SetupBinding['current']) =>
  value !== undefined && value !== null && value !== '';

export function useDraftSuggestions(
  scope: string,
  bindings: SetupBindings,
  commit: (values: Values) => void,
) {
  const touched = useRef<{ scope: string; keys: Set<SetupKey> }>({
    scope,
    keys: new Set(),
  });
  const [snapshot, setSnapshot] = useState<Snapshot>({
    scope,
    hints: {},
  });
  const active = snapshot.scope === scope ? snapshot.hints : {};
  const selectedPreset = snapshot.scope === scope ? snapshot.preset : undefined;
  const reset = () => {
    touched.current = { scope, keys: new Set() };
    setSnapshot({ scope, hints: {} });
  };
  const touch = (key: SetupKey) => {
    if (touched.current.scope !== scope)
      touched.current = { scope, keys: new Set() };
    touched.current.keys.add(key);
  };
  const removeHint = (key: SetupKey) =>
    setSnapshot((previous) => {
      if (previous.scope !== scope || !previous.hints[key]) return previous;
      const next = { ...previous.hints };
      delete next[key];
      return { ...previous, hints: next };
    });
  const mark = (key: SetupKey) => {
    touch(key);
    removeHint(key);
  };
  const explicit = (key: SetupKey) =>
    touched.current.scope === scope && touched.current.keys.has(key);
  const owns = (key: SetupKey, old: AppliedHint | undefined) =>
    old?.state === 'applied' &&
    old.value === bindings[key]?.current &&
    !explicit(key);
  const apply = (result: ReturnType<typeof setupResult>) => {
    const writes: Values = {};
    // A refresh can find independent hints, but cannot change a selected mode.
    const next: Hints = Object.fromEntries(
      Object.entries(active).filter(([, hint]) => hint.preset),
    );
    let alternatives = 0;
    for (const hint of result.hints) {
      if (next[hint.key]?.preset) continue;
      const binding = bindings[hint.key];
      const value = binding?.resolve(hint.value);
      if (!binding || value === undefined) continue;
      const current = binding.current;
      const old = active[hint.key];
      const owned = owns(hint.key, old);
      if (current === value && !owned) continue;
      if (
        binding.advisory ||
        explicit(hint.key) ||
        (populated(current) && !owned)
      ) {
        next[hint.key] = { hint, value, state: 'alternative' };
        alternatives++;
      } else {
        next[hint.key] = { hint, value, state: 'applied' };
        writes[hint.key] = value;
      }
    }
    setSnapshot({ scope, hints: next, preset: selectedPreset });
    if (Object.keys(writes).length) commit(writes);
    const count = Object.keys(writes).length;
    if (count)
      return `Suggested ${count} setting${count === 1 ? '' : 's'}. Your edits were kept. Nothing was saved.`;
    return alternatives
      ? 'Your settings were kept. Alternatives are shown beside the fields.'
      : 'No new supported settings were suggested. You can still configure manually.';
  };
  const resolvePreset = (profile: PublishedSetupProfile) => {
    // Generic sampling flags don't control audio generation or switch a model's
    // reasoning mode. A speech preset needs its own dedicated engine schema.
    if (/\b(speech|audio|voice|tts)\b/i.test(profile.label)) return [];
    return profile.hints.flatMap((hint) => {
      const binding = bindings[hint.key];
      if (!presetKeys.has(hint.key) || !binding || binding.advisory) return [];
      const value = binding.resolve(hint.value);
      return value === undefined
        ? []
        : [{ hint, value, state: 'applied' as const }];
    });
  };
  const presetSupports = (profile: PublishedSetupProfile) =>
    resolvePreset(profile).map(({ hint }) => hint.key);
  const applyPreset = (profile: PublishedSetupProfile) => {
    const resolved = resolvePreset(profile);
    if (!resolved.length)
      return 'This editor cannot apply any settings from that preset.';
    const replacement = new Map(
      resolved.map((entry) => [entry.hint.key, entry]),
    );
    const next = { ...active };
    const writes: Values = {};
    let kept = 0;
    for (const key of samplingKeys) {
      const old = active[key];
      const wanted = replacement.get(key);
      const current = bindings[key]?.current;
      const owned = owns(key, old);
      if (old?.preset) {
        delete next[key];
        if (owned && !wanted) {
          // Nothing in the new preset owns this field. Restore only the
          // independent value displaced by the old preset (if there was one).
          if (old.previous) next[key] = old.previous;
          writes[key] = old.previous?.value;
        }
      }
      if (!wanted) continue;
      if (explicit(key) || (populated(current) && !owned)) {
        if (current !== wanted.value) {
          next[key] = {
            ...wanted,
            state: 'alternative',
            preset: profile.label,
          };
          kept++;
        }
        continue;
      }
      const previous = owned ? (old?.preset ? old.previous : old) : undefined;
      // An existing manual value that equals a preset is not ours to clear.
      // An independent Suggest value, on the other hand, can become scoped
      // and be restored later when the user chooses a different preset.
      next[key] = { ...wanted, preset: profile.label, previous };
      if (current !== wanted.value) writes[key] = wanted.value;
    }
    setSnapshot({ scope, hints: next, preset: profile.label });
    if (Object.keys(writes).length) commit(writes);
    return Object.keys(writes).length
      ? `Applied ${profile.label} to the draft.${kept ? ' Your values were kept.' : ''} Nothing was saved.`
      : kept
        ? 'Your existing values were kept. This preset is shown as an alternative beside those fields.'
        : `${profile.label} matches the current draft. Nothing was saved.`;
  };
  const field = (key: SetupKey) => {
    const hint = active[key],
      binding = bindings[key];
    const basic = {
      applied: false,
      edit: () => {
        touch(key);
        // This listener runs in capture. A microtask can run before a
        // trusted input finishes bubbling, so defer the render to a task
        // and let the underlying controlled input keep the typed value.
        setTimeout(() => removeHint(key), 0);
      },
    };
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
        hint.state !== 'alternative' || binding.advisory || hint.preset
          ? undefined
          : () => {
              if (touched.current.scope === scope)
                touched.current.keys.delete(key);
              setSnapshot({
                scope,
                hints: { ...active, [key]: { ...hint, state: 'applied' } },
                preset: selectedPreset,
              });
              commit({ [key]: hint.value });
            },
    };
  };
  return {
    apply,
    applyPreset,
    selectedPreset,
    presetSupports,
    field,
    mark,
    reset,
  };
}
