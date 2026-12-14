import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ChoicePicker, PickerOption } from '@/components/choice-picker';
import { catalogFiles } from './contracts';
import { starters, type StarterTask as Task } from './discover-starters';
import type { api as request } from './ui';
import type { CatalogFiles, HostSettings, HostSnapshot } from './types';
import {
  projectorForBuild,
  recommendVariant,
  repositoryWeightFit,
  variantBudget,
} from './variant-fit';
import { byteSize, hfVariants } from './variants';

const labels: Record<Task, string> = {
  everyday: 'Write and summarize',
  coding: 'Help with code',
  images: 'Work with images',
};
export type StarterChoice = { repo: string; revision: string; file: string };

function sizeEvidence(
  manifest: CatalogFiles,
  task: Task,
  budget: number | null,
  host: HostSnapshot,
  settings: HostSettings | undefined,
  partialOffloadSupported: boolean | undefined,
) {
  if (budget === null) return { label: 'GPU budget unavailable' };
  const dependencies = manifest.capabilities?.dependencies ?? [];
  const projectors = dependencies.filter(
    (item) => !item.kind || item.kind === 'projector',
  );
  const listedVariants = hfVariants(manifest.files).filter(
    (variant) => variant.format === 'GGUF',
  );
  const variants = listedVariants.filter(
    (variant) =>
      task !== 'images' ||
      (manifest.capabilities?.input.includes('image') &&
        !!projectorForBuild(projectors, variant.id).recommended),
  );
  const fit = recommendVariant(variants, dependencies, budget);
  if (!fit.candidate) {
    // Without a confirmed GPU fit, don't describe a partial manifest as
    // over budget or offloadable based only on a different, complete variant.
    if (fit.evaluated === 0 || fit.evaluated !== listedVariants.length)
      return { label: 'Not enough file information' };
    const smallest = [...variants]
      .filter((variant) => variant.complete && variant.bytes !== null)
      .sort((a, b) => a.bytes! - b.bytes!)[0];
    const offload =
      smallest &&
      repositoryWeightFit(
        {
          id: smallest.id,
          type: 'Model weights',
          complete: smallest.complete,
          size: smallest.bytes,
          files: smallest.files,
        },
        dependencies,
        host,
        {
          gpuHeadroomMiB: settings?.gpu_headroom_mib,
          ramHeadroomMiB: settings?.ram_headroom_mib,
          sampleSeconds: settings?.sample_seconds,
          partialOffloadSupported,
        },
      );
    if (offload && offload.kind === 'offload') {
      return { label: 'Files may fit with CPU offload', size: offload.bytes };
    }
    return { label: 'Files exceed GPU budget' };
  }
  return {
    label: 'Files within GPU budget',
    size: fit.candidate.bytes + fit.candidate.companionBytes,
    file: fit.candidate.id,
  };
}

type Observation = {
  context_tokens: number;
  sample_count: number;
  gpu_mib: number;
  deployment: string;
  engine: string;
};

function observation(value: unknown): Observation | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Partial<Observation>;
  return Number.isInteger(row.sample_count) &&
    row.sample_count! >= 2 &&
    Number.isInteger(row.context_tokens) &&
    row.context_tokens! > 0 &&
    typeof row.gpu_mib === 'number' &&
    Number.isFinite(row.gpu_mib) &&
    row.gpu_mib > 0 &&
    typeof row.deployment === 'string' &&
    typeof row.engine === 'string'
    ? (row as Observation)
    : null;
}

type Suggestion = {
  name: string;
  repo: string;
  reason: string;
  label: string;
  size?: number;
  choice?: StarterChoice;
  unavailable?: boolean;
  measured?: Observation;
};

export function DiscoverGuide({
  api,
  host,
  settings,
  partialOffloadSupported,
  open,
}: {
  api: typeof request;
  host: HostSnapshot;
  settings?: HostSettings;
  partialOffloadSupported?: boolean;
  open: (repo: string, option?: StarterChoice) => void;
}) {
  const [context, setContext] = useState(8192);
  const [selection, select] = useState<{
    task: Task;
    bytes: number | null;
    host: HostSnapshot;
    settings: HostSettings | undefined;
    partialOffloadSupported: boolean | undefined;
  } | null>(null);
  const [finished, finish] = useState<{
    selection: typeof selection;
    results: Suggestion[];
  } | null>(null);
  const current =
    finished && finished.selection === selection ? finished.results : null;
  useEffect(() => {
    if (!selection) return;
    const controller = new AbortController();
    const { task, bytes } = selection;
    void Promise.all(
      starters[task].map(
        async ({ name, repo, reason }): Promise<Suggestion> => {
          try {
            const path =
              '/api/catalog/hf/files?' + new URLSearchParams({ repo });
            const manifest = catalogFiles(
              await api(path, undefined, controller.signal),
              path,
            );
            const evidence = sizeEvidence(
              manifest,
              task,
              bytes,
              selection.host,
              selection.settings,
              selection.partialOffloadSupported,
            );
            const sha256 = manifest.files.find(
              ({ name }) => name === evidence.file,
            )?.sha256;
            let measured: Observation | null = null;
            // Vision needs a separate match for the projector and actual media
            // workload. Never infer that from a text run on the same weights.
            if (
              task !== 'images' &&
              sha256 &&
              /^[a-f0-9]{64}$/.test(sha256) &&
              /^[a-f0-9]{40}$/.test(manifest.revision)
            ) {
              const observedPath =
                '/api/catalog/observed-fit?' +
                new URLSearchParams({
                  repo,
                  revision: manifest.revision,
                  sha256,
                  context: String(context),
                });
              try {
                const result = observation(
                  await api(observedPath, undefined, controller.signal),
                );
                if (result?.context_tokens === context) measured = result;
              } catch {
                // A history lookup failure cannot discard usable file metadata.
              }
            }
            const measuredFits =
              bytes !== null &&
              measured !== null &&
              measured.gpu_mib * 1024 ** 2 <= bytes;
            return {
              name,
              repo,
              reason,
              label: measured
                ? measuredFits
                  ? 'Observed GPU use within budget'
                  : 'Observed GPU use exceeds budget'
                : evidence.label,
              measured: measured ?? undefined,
              size: evidence.size,
              choice:
                evidence.file && (!measured || measuredFits)
                  ? { repo, revision: manifest.revision, file: evidence.file }
                  : undefined,
            };
          } catch {
            return {
              name,
              repo,
              reason,
              label: 'Couldn’t check files',
              unavailable: true,
            };
          }
        },
      ),
    ).then((results) => {
      if (!controller.signal.aborted)
        finish({
          selection,
          results: results.sort(
            (a, b) =>
              Number(Boolean(b.choice)) - Number(Boolean(a.choice)) ||
              Number(Boolean(b.measured)) - Number(Boolean(a.measured)) ||
              Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable)),
          ),
        });
    });
    return () => controller.abort();
  }, [api, selection, context]);

  return (
    <section
      aria-labelledby="discover-guide-label"
      className="mb-5 rounded-lg border bg-card p-4"
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="discover-guide-label" className="font-semibold">
          What can I run?
        </h2>
        <p className="text-sm text-muted-foreground">
          Pick a task to see two curated starters and check their file sizes
          against your GPU.
        </p>
      </div>
      <div
        role="group"
        aria-label="Model task"
        className="mt-3 flex flex-wrap gap-2"
      >
        {(Object.keys(labels) as Task[]).map((task) => (
          <Button
            key={task}
            type="button"
            size="sm"
            variant={selection?.task === task ? 'secondary' : 'outline'}
            aria-pressed={selection?.task === task}
            onClick={() =>
              select({
                task,
                host,
                settings,
                partialOffloadSupported,
                bytes:
                  variantBudget(
                    host,
                    settings?.gpu_headroom_mib,
                    settings?.sample_seconds,
                  )?.bytes ?? null,
              })
            }
          >
            {labels[task]}
          </Button>
        ))}
      </div>
      {selection && (
        <label className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          Intended context
          <ChoicePicker
            label="Intended context"
            value={context}
            onValueChange={(pickedValue) => {
              setContext(Number(pickedValue));
              finish(null);
            }}
          >
            {[4096, 8192, 16384, 32768, 65536, 131072].map((tokens) => (
              <PickerOption key={tokens} value={tokens}>
                {tokens / 1024}K tokens
              </PickerOption>
            ))}
          </ChoicePicker>
        </label>
      )}
      {selection && !current && (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Checking starter models…
        </p>
      )}
      {current && (
        <>
          <ul aria-label="Starter models" className="mt-3 divide-y border-y">
            {current.map(
              ({ repo, name, reason, label, size, choice, measured }) => (
                <li
                  key={repo}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <span>
                    <span className="block text-sm font-medium">{name}</span>
                    <span className="block text-sm text-muted-foreground">
                      {reason}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {!measured && size ? byteSize(size) + ' · ' : ''}
                      {label}
                    </span>
                    {measured && (
                      <span className="block text-xs text-muted-foreground">
                        {byteSize(measured.gpu_mib * 1024 ** 2)} GPU buffers
                        across {measured.sample_count} runs
                        {' · '}
                        {measured.deployment} ({measured.engine})
                      </span>
                    )}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant={choice ? 'secondary' : 'outline'}
                    aria-label={'Review files for ' + name}
                    onClick={() => open(repo, choice)}
                  >
                    Review files
                  </Button>
                </li>
              ),
            )}
          </ul>
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {selection?.bytes === null
              ? 'No recent GPU reading. You can still review files.'
              : current.some(({ measured }) => measured)
                ? 'Observed readings use the recorded deployment settings on this hardware. File-only estimates do not include context or engine support.'
                : 'File sizes compared with available GPU memory at check time. Context and engine support aren’t checked here.'}
          </p>
        </>
      )}
    </section>
  );
}
