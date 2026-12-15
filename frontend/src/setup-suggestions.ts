import * as d from './decode.ts';
import type { RuntimeField } from './types';

export type SetupKey =
  | 'quant'
  | 'engine'
  | 'context'
  | 'temp'
  | 'top-p'
  | 'top-k'
  | 'min-p'
  | 'presence-penalty'
  | 'repeat-penalty'
  | 'reasoning';
export type SetupHint = {
  key: SetupKey;
  value: string | number;
  quote: string;
  source_url: string;
};
export type SetupSource = { repo?: string | null; revision?: string | null };
export const setupKeys = [
  'quant',
  'engine',
  'context',
  'temp',
  'top-p',
  'top-k',
  'min-p',
  'presence-penalty',
  'repeat-penalty',
  'reasoning',
] as const;
const helperState = d.oneOf('ready', 'needs-runtime', 'needs-model');
const helperChoices = d.array(
  d.object({
    id: d.oneOf('smol', 'qwen', 'nuextract'),
    label: d.string,
    status: helperState,
    download_bytes: d.number,
    ram_mib: d.number,
  }),
);
export const setupHelper = d.object<{
  status: ReturnType<typeof helperState>;
  download_bytes: number;
  choices?: ReturnType<typeof helperChoices>;
}>({
  status: helperState,
  download_bytes: d.number,
  choices: d.optional(helperChoices),
});
const setupHint = d.object<SetupHint>({
  key: d.oneOf(...setupKeys),
  value: d.union(d.string, d.number),
  quote: d.string,
  source_url: d.string,
});
export type PublishedSetupProfile = {
  label: string;
  hints: SetupHint[];
  recommended?: boolean;
};
const guide = d.object({
  key: d.oneOf(
    'ceiling',
    'output',
    'mode',
    'efforts',
    'tools',
    'image',
    'approx_context',
    'temperature_bound',
    'effort_options',
    'vision',
  ),
  value: d.union(d.string, d.number),
  quote: d.string,
  source_url: d.string,
});
export type PublisherGuide = ReturnType<typeof guide>;
const interpretation = d.oneOf('selected', 'abstained', 'unavailable');
const packings = d.array(d.object({ device: d.string, hint: setupHint }));
export const setupResult = d.object<{
  method: 'rules' | 'local-model';
  hints: SetupHint[];
  profiles?: PublishedSetupProfile[];
  guidance?: PublisherGuide[];
  helper: ReturnType<typeof helperState>;
  choices?: ReturnType<typeof helperChoices>;
  interpretation?: ReturnType<typeof interpretation>;
  packings?: ReturnType<typeof packings>;
  download_bytes: number;
}>({
  method: d.oneOf('rules', 'local-model'),
  choices: d.optional(helperChoices),
  interpretation: d.optional(interpretation),
  packings: d.optional(packings),
  hints: d.array(setupHint),
  guidance: d.optional(d.array(guide)),
  profiles: d.optional(
    d.array(
      d.object<PublishedSetupProfile>({
        label: d.string,
        hints: d.array(setupHint),
        recommended: d.optional(d.boolean),
      }),
    ),
  ),
  helper: helperState,
  download_bytes: d.number,
});

export function setupSourceKey(source: SetupSource | undefined) {
  if (
    !source?.repo ||
    !source.revision ||
    !/^[a-f0-9]{40}$/.test(source.revision)
  )
    return '';
  return new URLSearchParams({
    repo: source.repo,
    revision: source.revision,
  }).toString();
}

export function safeSource(url: string) {
  try {
    const link = new URL(url);
    if (
      link.origin === 'https://huggingface.co' &&
      /^\/[\w.-]+\/[\w.-]+\/blob\/[a-f0-9]{40}\/(?:README\.md|README|readme\.md)$/.test(
        link.pathname,
      ) &&
      !link.username &&
      !link.password &&
      !link.search &&
      !link.hash
    )
      return link.href;
  } catch {
    /* Invalid links never become clickable. */
  }
}

export function allowedNumber(value: unknown, flag: RuntimeField | undefined) {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    !!flag &&
    (!['int', 'integer'].includes(flag.type ?? '') ||
      Number.isInteger(value)) &&
    (flag.min == null || value >= flag.min) &&
    (flag.max == null || value <= flag.max)
  );
}

export const samplingKeys = [
  'temp',
  'top-p',
  'top-k',
  'min-p',
  'presence-penalty',
  'repeat-penalty',
] as const;
export const setupLabels = {
  temp: 'Temperature',
  'top-p': 'Top P',
  'top-k': 'Top K',
  'min-p': 'Min P',
  'presence-penalty': 'Presence penalty',
  'repeat-penalty': 'Repetition penalty',
};

export function suggestedEngine(
  key: unknown,
  format: string | undefined,
  runtimes: readonly {
    id: string;
    engine: string;
    managed?: { source?: string };
    capabilities?: { formats?: string[] };
  }[],
) {
  if (!format || !['prism', 'llama.cpp', 'vllm'].includes(String(key))) return;
  const matches = runtimes.filter(
    (r) =>
      r.capabilities?.formats?.includes(format) &&
      (key === 'prism'
        ? r.managed?.source === 'prism'
        : r.engine === key &&
          (key !== 'llama.cpp' ||
            !r.managed?.source ||
            r.managed.source === 'llama.cpp')),
  );
  if (matches.length === 1) return matches[0].id;
}
