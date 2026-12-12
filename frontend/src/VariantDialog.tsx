import { FileTypeChip } from '@/components/file-inventory';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CapabilityBadges } from '@/components/capability-badges';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { FieldSet, FieldLegend } from '@/components/ui/field';
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@/components/workspace';
import { ArrowUpRight, Download, LoaderCircle } from 'lucide-react';
import { byteSize, hfVariants, matchesVariantQuery } from './variants';
import { Input } from '@/components/ui/input';
import {
  projectorForBuild,
  recommendVariant,
  variantBudget,
} from './variant-fit';

import type {
  CatalogFiles,
  CatalogRevision,
  CatalogModel,
  HostSnapshot,
  HostSettings,
} from './types';
import type { api as request } from './ui';
import { readApi } from './ui';
import { array } from './decode';
import { catalogFiles, catalogRevision, catalogModel } from './contracts';
import { repoPath } from './navigation';
type Props = {
  source: 'hf';
  starter?: { revision: string; file: string };
  pinnedRevision?: string;
  host: HostSnapshot;
  settings?: Pick<HostSettings, 'gpu_headroom_mib' | 'sample_seconds'>;
  name: string;
  api: typeof request;
  close: () => void;
  queued: () => void;
  openModel: (name: string) => void;
};
export function VariantDialog({
  source,
  host,
  settings,
  name,
  api,
  close,
  queued,
  openModel,
  starter,
  pinnedRevision,
}: Props) {
  const [data, setData] = useState<CatalogFiles | null>(null),
    [refs, setRefs] = useState<CatalogRevision[]>([]),
    [revision, setRevision] = useState(
      starter?.revision ?? pinnedRevision ?? 'main',
    );
  const [exact, setExact] = useState(''),
    [filter, setFilter] = useState(''),
    [limit, setLimit] = useState(8),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [submitting, setSubmitting] = useState(false),
    [related, setRelated] = useState<CatalogModel[] | null>(null),
    [relatedBusy, setRelatedBusy] = useState(false);
  const [projector, setProjector] = useState<string | null>(null);
  const variants = useMemo(
    () =>
      data ? hfVariants(data.files, data.bundle_map?.['Model snapshot']) : [],
    [data],
  );
  const unidentifiedSnapshot =
    data?.files.some((file) => file.name.endsWith('.safetensors')) &&
    !data.bundle_map?.['Model snapshot'];
  // Don't change the checked file or reorder rows during a live VRAM update.
  const [budget] = useState(() =>
    variantBudget(host, settings?.gpu_headroom_mib, settings?.sample_seconds),
  );
  const [draftChoice, setDraftChoice] = useState('');
  const dependencies = data?.capabilities?.dependencies ?? [];
  const projectors = dependencies.filter(
    (item) => !item.kind || item.kind === 'projector',
  );
  const fit =
    budget && variants.length > 1 && variants.some((v) => v.format === 'GGUF')
      ? recommendVariant(variants, dependencies, budget.bytes)
      : null;
  const starterId =
    starter &&
    data?.revision === starter.revision &&
    variants.some((v) => v.id === starter.file && v.complete)
      ? starter.file
      : undefined;
  const suggestedId = starterId ?? fit?.candidate?.id;
  const selected =
    variants.length === 1
      ? variants[0]
      : variants.find((v) => v.id === (exact || suggestedId));
  const ready = !!selected && selected.complete && selected.bytes !== null;
  const ordered = suggestedId
    ? [
        ...variants.filter((v) => v.id === suggestedId),
        ...variants.filter((v) => v.id !== suggestedId),
      ]
    : variants;
  const visible = ordered.filter((variant) =>
    matchesVariantQuery(variant, filter),
  );
  const drafts = dependencies.filter(
    (item) =>
      item.kind === 'draft-head' &&
      item.status === 'header-confirmed' &&
      selected &&
      item.matched_weights?.includes(selected.id) &&
      item.size,
  );
  const unresolved = dependencies.filter(
    (item) =>
      item.kind === 'projector-candidate' ||
      (item.kind === 'draft-head' &&
        !drafts.some((draft) => draft.name === item.name)),
  );
  const selectedDraft = drafts.find((item) => item.name === draftChoice);
  const matchesVariant = (item: (typeof projectors)[number]) =>
    Boolean(selected && item.matched_weights?.includes(selected.id));
  // A projector matched to a different set of weights is not a choice for
  // this build. Unmatched files remain labeled manual choices.
  const availableProjectors = projectors.filter(
    (item) => !item.matched_weights?.length || matchesVariant(item),
  );
  const { associated, recommended } = projectorForBuild(
    availableProjectors,
    selected?.id,
  );
  const projectorChoice = projector ?? recommended?.name ?? '';
  const selectedProjector =
    selected?.format === 'GGUF'
      ? availableProjectors.find((file) => file.name === projectorChoice)
      : undefined;
  const includedFiles = selected
    ? [
        ...selected.files,
        ...(selectedProjector ? [selectedProjector] : []),
        ...(selectedDraft ? [selectedDraft] : []),
      ]
    : [];
  const totalBytes =
    selected?.bytes != null
      ? selected.bytes +
        (selectedProjector?.size ?? 0) +
        (selectedDraft?.size ?? 0)
      : null;
  const supplier = 'Hugging Face';
  const url = `https://huggingface.co/${name}`;
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    setData(null);
    setFilter('');
    setLimit(8);
    setExact('');
    setProjector(null);
    setDraftChoice('');
    (async () => {
      try {
        const next = await readApi(
          `/api/catalog/hf/files?repo=${encodeURIComponent(name)}&revision=${encodeURIComponent(revision)}`,
          catalogFiles,
          undefined,
          api,
        );
        if (!active) return;
        setData(next);
      } catch (e) {
        if (active) setError(String(e));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [source, name, revision, api]);
  useEffect(() => {
    let active = true;
    if (source === 'hf')
      readApi(
        '/api/catalog/hf/revisions?repo=' + encodeURIComponent(name),
        array(catalogRevision),
        undefined,
        api,
      )
        .then((r) => {
          if (active) setRefs(r);
        })
        .catch(() => {
          if (active)
            setNotice('Branch list unavailable; using the selected revision.');
        });
    return () => {
      active = false;
    };
  }, [source, name, api]);
  async function download() {
    if (!ready || !selected || !data) return;
    setSubmitting(true);
    setError('');
    try {
      await api('/api/downloads', {
        repo: name,
        revision: data.revision,
        filename: selected.id,
        ...(revision === 'main' ||
        (refs.some((ref) => ref.name === revision && ref.kind === 'branch') &&
          !refs.some((ref) => ref.name === revision && ref.kind === 'tag'))
          ? { upstream_ref: revision }
          : {}),
        ...(selectedProjector ? { projector: selectedProjector.name } : {}),
        ...(selectedDraft ? { draft: selectedDraft.name } : {}),
      });
      queued();
      close();
    } catch (e) {
      setError(String(e));
      setSubmitting(false);
    }
  }
  return (
    <Dialog
      title="Choose a variant"
      close={close}
      busy={submitting}
      wide
      guardChanges={false}
    >
      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Badge variant="secondary">{supplier}</Badge>
          <p className="mt-2 break-words">{name}</p>
        </div>
        <Button
          nativeButton={false}
          variant="ghost"
          size="icon"
          render={
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${name} on ${supplier}`}
            />
          }
        >
          <ArrowUpRight />
        </Button>
      </div>
      <div className="variant-body" aria-busy={loading}>
        {source === 'hf' && (
          <label className="variant-revision">
            Revision
            <ChoicePicker
              label="Revision"
              disabled={loading || submitting}
              value={revision}
              onValueChange={(pickedValue) => {
                setRelated(null);
                setRevision(pickedValue);
              }}
            >
              {starter && (
                <PickerOption value={starter.revision}>
                  Checked version · {starter.revision.slice(0, 7)}
                </PickerOption>
              )}
              {pinnedRevision && pinnedRevision !== starter?.revision && (
                <PickerOption value={pinnedRevision}>
                  Linked commit · {pinnedRevision.slice(0, 7)}
                </PickerOption>
              )}
              {!refs.some((r) => r.name === 'main') && (
                <PickerOption value="main">main</PickerOption>
              )}
              {refs.map((r) => (
                <PickerOption key={r.kind + ':' + r.name} value={r.name}>
                  {r.name} · {r.kind}
                </PickerOption>
              ))}
            </ChoicePicker>
          </label>
        )}
        {error && (
          <Alert variant="destructive" className="mb-5" role="alert">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3 whitespace-pre-line">
              {error}
            </AlertDescription>
          </Alert>
        )}
        {notice && <p>{notice}</p>}
        {loading ? (
          <div className="variant-loading" role="status">
            <LoaderCircle size={24} />
            Loading available variants…
          </div>
        ) : (
          data && (
            <>
              {variants.length === 0 && (
                <p>
                  No primary downloadable weights were found in this repository.
                  Try a linked quantization below.
                </p>
              )}
              {unidentifiedSnapshot && (
                <p className="text-sm text-muted-foreground">
                  No Safetensors snapshot could be identified.{' '}
                  <a
                    href={'#/' + repoPath(name, { revision: data.revision })}
                    className="underline"
                    onClick={close}
                  >
                    Browse repository files
                  </a>{' '}
                  to inspect published weights and adapters separately.
                </p>
              )}
              {data.capabilities && (
                <section className="model-section">
                  <h3>Detected capabilities</h3>
                  <CapabilityBadges hints={data.capabilities} showLabels />
                </section>
              )}
              {variants.length > 0 && (
                <FieldSet className="variant-field">
                  <FieldLegend>
                    Available builds · {variants.length}
                  </FieldLegend>
                  {!starterId && fit && budget && (
                    <p className="mb-2 text-sm text-muted-foreground">
                      {fit.candidate
                        ? `Largest build within the ${byteSize(budget.bytes)} budget on ${budget.gpu}${fit.candidate.companionBytes ? ', allowing for a projector' : ''}.`
                        : fit.evaluated
                          ? `No complete build with known sizes meets the ${byteSize(budget.bytes)} budget on ${budget.gpu}. You can still choose one.`
                          : 'Not enough file or companion information to recommend a build.'}{' '}
                      Based on free VRAM when opened, with a memory cushion.
                      Long contexts or added companions may need more memory.
                    </p>
                  )}
                  {variants.length > 6 && (
                    <Input
                      className="mb-2"
                      aria-label="Filter builds"
                      placeholder="Filter by filename or quant"
                      value={filter}
                      onChange={(event) => {
                        setFilter(event.target.value);
                        setLimit(8);
                      }}
                    />
                  )}
                  <div className="variant-builds">
                    {visible.slice(0, limit).map((variant) => {
                      const quant =
                        variant.quant === 'Other / default'
                          ? 'Quant not identified'
                          : [
                              variant.quant,
                              variant.suffix === 'None' ? '' : variant.suffix,
                            ]
                              .filter(Boolean)
                              .join('_');
                      return (
                        <label className="variant-build" key={variant.id}>
                          <input
                            type="radio"
                            name="exact-variant"
                            checked={selected?.id === variant.id}
                            disabled={submitting}
                            onChange={() => {
                              setExact(variant.id);
                              setProjector(null);
                              setDraftChoice('');
                            }}
                          />
                          <span className="variant-build-name">
                            <FileTypeChip role="Model weights" />
                            <strong>{variant.label}</strong>
                            {variant.id === suggestedId && (
                              <span className="mt-1 block">
                                <Badge variant="secondary">
                                  {variant.id === starterId
                                    ? 'From starter list'
                                    : 'Recommended for this GPU'}
                                </Badge>
                              </span>
                            )}
                            <small>
                              {variant.format} · {quant}
                              {variant.quantSource === 'header'
                                ? ' · from GGUF header'
                                : ''}
                              {variant.note && (
                                <>
                                  {' '}
                                  · <span>{variant.note}</span>
                                </>
                              )}
                            </small>
                          </span>
                          <span className="variant-build-size">
                            {byteSize(variant.bytes)}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {visible.length === 0 && (
                    <p>No available builds match this filter.</p>
                  )}
                  {visible.length > limit && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setLimit((count) => count + 8)}
                    >
                      Show more builds ({visible.length - limit} remaining)
                    </Button>
                  )}
                </FieldSet>
              )}
              {source === 'hf' &&
                selected?.format === 'GGUF' &&
                !!availableProjectors.length && (
                  <label className="variant-companion">
                    <span>
                      <FileTypeChip role="Projector candidate" /> Multimodal
                      projector
                    </span>
                    <ChoicePicker
                      label="Multimodal projector"
                      value={projectorChoice}
                      disabled={submitting}
                      onValueChange={(pickedValue) => setProjector(pickedValue)}
                    >
                      <PickerOption value="">
                        Do not download a projector
                      </PickerOption>
                      {[...availableProjectors]
                        .sort(
                          (a, b) =>
                            Number(matchesVariant(b)) -
                            Number(matchesVariant(a)),
                        )
                        .map((d) => (
                          <PickerOption key={d.name} value={d.name}>
                            {d.name} · {byteSize(d.size)}
                            {(d.modalities ?? [])
                              .map(
                                (mode) =>
                                  ({
                                    input_image: 'Image input',
                                    input_audio: 'Audio input',
                                    output_audio: 'Audio output',
                                  })[mode],
                              )
                              .filter(Boolean)
                              .map((mode) => ' · ' + mode)
                              .join('')}
                            {d.name === recommended?.name
                              ? ' · Recommended'
                              : d.status === 'header-confirmed'
                                ? ' · Projector header detected'
                                : matchesVariant(d)
                                  ? ' · Matching filename'
                                  : ''}
                          </PickerOption>
                        ))}
                    </ChoicePicker>
                    <small>
                      {recommended?.match_reason
                        ? `${recommended.match_reason}. Runtime compatibility is not yet verified.`
                        : associated.length > 1
                          ? 'Several files match this variant. Choose which one to download.'
                          : 'No clear match for this variant. You can choose a file manually or download weights only.'}
                    </small>
                  </label>
                )}
              {source === 'hf' &&
                selected?.format === 'GGUF' &&
                drafts.length > 0 && (
                  <label className="variant-companion">
                    <span>
                      <FileTypeChip role="Drafting head candidate" /> MTP draft
                      head (optional)
                    </span>
                    <ChoicePicker
                      label="MTP draft head (optional)"
                      value={selectedDraft?.name || ''}
                      disabled={submitting}
                      onValueChange={(pickedValue) =>
                        setDraftChoice(pickedValue)
                      }
                    >
                      <PickerOption value="">
                        Download without a draft head
                      </PickerOption>
                      {drafts.map((draft) => (
                        <PickerOption key={draft.name} value={draft.name}>
                          {draft.name} · {byteSize(draft.size)}
                        </PickerOption>
                      ))}
                    </ChoicePicker>
                    <small>
                      Download this only if you want to try MTP. It won’t turn
                      it on.
                    </small>
                  </label>
                )}
              {unresolved.length > 0 && (
                <details className="variant-unverified">
                  <summary>
                    Companion files not confirmed for this build
                  </summary>
                  <ul>
                    {unresolved.map((file) => (
                      <li key={file.name}>{file.name}</li>
                    ))}
                  </ul>
                </details>
              )}
              {variants.length === 0 &&
                dependencies.some((item) => item.kind === 'draft-head') && (
                  <p className="muted">
                    These are draft candidates, not standalone models. Open the
                    repository files to inspect or download them.
                  </p>
                )}
              {selected && (
                <section className="variant-summary" aria-live="polite">
                  {!selected.complete && (
                    <p className="error-text">
                      The supplier listing is missing shards. This variant
                      cannot be downloaded.
                    </p>
                  )}
                  {selected.bytes === null && (
                    <p>
                      Download is unavailable until the supplier reports file
                      sizes.
                    </p>
                  )}
                  <details>
                    <summary>
                      {includedFiles.length} file
                      {includedFiles.length === 1 ? '' : 's'} included
                    </summary>
                    <ul>
                      {includedFiles.map((file) => (
                        <li key={file.name}>
                          <code>{file.name}</code>
                          <span>{byteSize(file.size)}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="variant-commit">
                      Pinned commit: {data.revision}
                    </p>
                  </details>
                </section>
              )}
              {source === 'hf' && (
                <details
                  className="variant-related"
                  open={variants.length === 0 || undefined}
                >
                  <summary>Find builds in other repositories</summary>
                  <p>
                    Some suppliers publish quantizations in separate
                    repositories.
                  </p>
                  <Button
                    variant="outline"
                    type="button"
                    disabled={relatedBusy || submitting}
                    onClick={async () => {
                      setRelatedBusy(true);
                      try {
                        setRelated(
                          await readApi(
                            '/api/catalog/hf/quantizations?repo=' +
                              encodeURIComponent(name),
                            array(catalogModel),
                            undefined,
                            api,
                          ),
                        );
                      } catch (e) {
                        setError(String(e));
                      } finally {
                        setRelatedBusy(false);
                      }
                    }}
                  >
                    {relatedBusy ? 'Loading…' : 'Find related quantizations'}
                  </Button>
                  {related?.length === 0 && (
                    <p>No linked quantizations declared upstream.</p>
                  )}
                  {related?.map((r) => (
                    <Button
                      variant="outline"
                      type="button"
                      className="variant-related-item"
                      key={r.id}
                      disabled={submitting}
                      onClick={() => openModel(r.id)}
                    >
                      {r.id}
                    </Button>
                  ))}
                </details>
              )}
            </>
          )
        )}
      </div>
      <div className="dialog-actions">
        <span className="mr-auto text-muted-foreground">
          {selected ? byteSize(totalBytes) : 'Choose your variant'}
        </span>
        <Button
          variant="outline"
          type="button"
          disabled={submitting}
          onClick={close}
        >
          Cancel
        </Button>
        <Button
          variant="default"
          type="button"
          disabled={loading || submitting || !ready}
          onClick={download}
        >
          <Download />
          {submitting ? 'Queuing…' : 'Download'}
        </Button>
      </div>
    </Dialog>
  );
}
