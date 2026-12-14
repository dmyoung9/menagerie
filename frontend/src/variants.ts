export type CatalogFile = {
  name: string;
  size: number | null;
  sha256?: string | null;
  role?: string;
  quantization?: string;
};
export type Variant = {
  id: string;
  label: string;
  format: string;
  quant: string;
  suffix: string;
  parameters: string;
  files: CatalogFile[];
  bytes: number | null;
  complete: boolean;
  note?: string;
  quantSource?: 'header' | 'name';
};
export const QUANTS = [
  'IQ1',
  'IQ2',
  'IQ3',
  'IQ4',
  'Q2_K',
  'Q3_K',
  'Q4_0',
  'Q4_1',
  'Q4_K',
  'Q5_0',
  'Q5_1',
  'Q5_K',
  'Q6_K',
  'Q8_0',
  'Q8_K',
  'F16',
  'BF16',
  'F32',
];
export const SUFFIXES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'None'];
export const parameterSize = (text: string) =>
  text
    .match(/(?:^|[-_/:])(\d+(?:\.\d+)?[BM])(?=[-_.:/]|$)/i)?.[1]
    .toUpperCase() || 'Unspecified';
export { bytes as byteSize } from './lib/formatters.ts';

export function quantization(name: string): { quant: string; suffix: string } {
  const stem = name.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/i, '');
  // Allow publisher prefixes, folder-based variants, and modifiers after the
  // quant token. Conflicting tokens aren't enough evidence to pick one.
  const values = [
    ...stem.matchAll(
      /(?:^|[-_./:])((?:IQ\d(?:_(?:XXS|XS|XL|NL|S|M|L))?|Q\d+_K(?:_(?:XXS|XS|XL|S|M|L))?|Q\d+_[01]|PQ\d+_[01]|TQ\d_[01]|MXFP4(?:_MOE)?|NVFP4|F8_E4M3|BF16|FP16|F16|F32))(?=$|[-_./:])/gi,
    ),
  ].map((match) => match[1].toUpperCase().replace('FP16', 'F16'));
  if (new Set(values).size !== 1)
    return { quant: 'Other / default', suffix: 'None' };
  const suffix = values[0].match(/_(XXS|XS|XL|NL|S|M|L)$/);
  return suffix
    ? { quant: values[0].slice(0, -suffix[0].length), suffix: suffix[1] }
    : { quant: values[0], suffix: 'None' };
}

function variantTerms(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s_./:-]+/)
    .filter(Boolean);
}

export function matchesVariantQuery(variant: Variant, query: string): boolean {
  const wanted = variantTerms(query);
  const label =
    variant.quant === 'Other / default'
      ? 'quant not identified'
      : variant.quant;
  const available = variantTerms(
    [
      variant.id,
      variant.label,
      variant.format,
      label,
      variant.suffix === 'None' ? '' : variant.suffix,
      variant.parameters === 'Unspecified' ? '' : variant.parameters,
    ].join(' '),
  );
  return wanted.every((term) =>
    available.some(
      (token) => token === term || (term.length > 2 && token.includes(term)),
    ),
  );
}

export function hfVariants(
  files: CatalogFile[],
  snapshotFiles?: string[],
): Variant[] {
  const grouped = new Map<string, CatalogFile[]>();
  const splitName = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith('.gguf')) continue;
    if (
      file.role === 'draft-head' ||
      file.role === 'draft-candidate' ||
      file.role === 'projector' ||
      file.role === 'projector-candidate'
    )
      continue;
    const basename = file.name.split('/').at(-1) ?? file.name;
    if (/^(?:mmproj|imatrix|mtp|dflash2?)(?:[-_.]|$)/i.test(basename)) continue;
    const split = file.name.match(splitName);
    // The unsplit file and sharded export are distinct even with the same stem.
    const group = split ? `split:${split[1]}:${split[3]}` : `file:${file.name}`;
    grouped.set(group, [...(grouped.get(group) || []), file]);
  }
  const result: Variant[] = [];
  for (const unsorted of grouped.values()) {
    const entries = [...unsorted].sort((a, b) => a.name.localeCompare(b.name));
    const split = entries[0].name.match(splitName);
    const complete =
      !split ||
      (entries.length === Number(split[3]) &&
        entries.every(
          (file, i) => Number(file.name.match(splitName)?.[2]) === i + 1,
        ));
    const label = split ? `${split[1]}.gguf` : entries[0].name;
    const filenameQuant = quantization(label);
    const header = entries.find((file) => file.quantization)?.quantization;
    const headerQuant = header ? quantization(header) : null;
    const quant =
      headerQuant?.quant !== 'Other / default' && headerQuant
        ? headerQuant
        : filenameQuant;
    result.push({
      id: entries[0].name,
      label,
      format: 'GGUF',
      ...quant,
      quantSource:
        quant === headerQuant
          ? 'header'
          : quant.quant === 'Other / default'
            ? undefined
            : 'name',
      parameters: parameterSize(label),
      files: entries,
      bytes: entries.some((f) => f.size == null)
        ? null
        : entries.reduce((n, f) => n + f.size!, 0),
      complete,
      note: split
        ? `${entries.length} of ${Number(split[3])} shards`
        : undefined,
    });
  }
  if (snapshotFiles?.some((name) => name.endsWith('.safetensors'))) {
    const memberNames = new Set(snapshotFiles);
    const snapshot = files.filter((file) => memberNames.has(file.name));
    const complete = snapshot.length === memberNames.size;
    result.push({
      id: '__safetensors__',
      label: 'Complete safetensors snapshot',
      format: 'Safetensors',
      quant: 'As published',
      suffix: 'None',
      parameters: 'Unspecified',
      files: snapshot,
      bytes:
        !complete || snapshot.some((f) => f.size == null || f.size <= 0)
          ? null
          : snapshot.reduce((n, f) => n + f.size!, 0),
      complete,
      note: complete
        ? undefined
        : 'The published snapshot is missing required files',
    });
  }
  return result;
}
