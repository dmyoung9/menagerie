import * as d from './decode.ts';
import type { GroupRow } from './repository-model';
import type { RepositoryWeightFit } from './variant-fit';
import type { RuntimeField } from './types';

export type SetupKey =
  | 'quant'
  | 'engine'
  | 'context'
  | 'temp'
  | 'top-p'
  | 'top-k'
  | 'min-p'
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
  'reasoning',
] as const;
const helperState = d.oneOf('ready', 'needs-runtime', 'needs-model');
export const setupHelper = d.object<{
  status: ReturnType<typeof helperState>;
  download_bytes: number;
}>({
  status: helperState,
  download_bytes: d.number,
});
export const setupResult = d.object<{
  method: 'rules' | 'local-model';
  hints: SetupHint[];
  helper: ReturnType<typeof helperState>;
  download_bytes: number;
}>({
  method: d.oneOf('rules', 'local-model'),
  hints: d.array(
    d.object<SetupHint>({
      key: d.oneOf(...setupKeys),
      value: d.union(d.string, d.number),
      quote: d.string,
      source_url: d.string,
    }),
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

export function chooseSetupFile(
  rows: readonly GroupRow[],
  estimates: ReadonlyMap<string, RepositoryWeightFit>,
  hint?: SetupHint,
) {
  const available = rows.filter(
    (r) =>
      (/\.gguf$/i.test(r.name) || r.kind === 'gguf_split') &&
      r.type === 'Model weights' &&
      r.complete &&
      r.count > r.downloaded_count &&
      r.downloading_count === 0 &&
      typeof r.size === 'number' &&
      r.size > 0 &&
      r.quantization !== 'Unknown',
  );
  const wanted = hint?.value;
  const named =
    typeof wanted === 'string' && /^[A-Z0-9_]+$/i.test(wanted)
      ? available.filter((row) =>
          row.files.some(({ name }) =>
            new RegExp(`(?:^|[\\/_-])${wanted}(?:[.-]|$)`, 'i').test(name),
          ),
        )
      : [];
  const fits = (r: GroupRow) => estimates.get(r.id)?.kind === 'fits';
  const exact = named.length === 1 ? named[0] : undefined;
  // A card-backed choice may be offered when there is no telemetry. Never
  // preselect a known non-fit, ambiguous filename or unrelated companion.
  if (exact && (fits(exact) || estimates.get(exact.id)?.kind === 'unknown')) {
    return {
      row: exact,
      label: String(wanted),
      evidence: hint,
      reason: estimates.get(exact.id)?.reason,
    };
  }
  const candidates = available
    .filter(fits)
    .sort((a, b) => b.size! - a.size! || a.id.localeCompare(b.id));
  const best = candidates[0];
  if (!best || candidates[1]?.size === best.size) return;
  return {
    row: best,
    label: best.quantization,
    evidence: hint && exact ? hint : undefined,
    reason: estimates.get(best.id)?.reason,
  };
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

export const samplingKeys = ['temp', 'top-p', 'top-k', 'min-p'] as const;
export const setupLabels = {
  temp: 'Temperature',
  'top-p': 'Top P',
  'top-k': 'Top K',
  'min-p': 'Min P',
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
