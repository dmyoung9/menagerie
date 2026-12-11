import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { catalogFiles } from './contracts';
import { starters, type StarterTask as Task } from './discover-starters';
import type { api as request } from './ui';
import type { CatalogFiles, HostSettings, HostSnapshot } from './types';
import {
  projectorForBuild,
  recommendVariant,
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
    return {
      label:
        fit.evaluated && fit.evaluated === listedVariants.length
          ? 'Files exceed GPU budget'
          : 'Not enough file information',
    };
  }
  return {
    label: 'Files within GPU budget',
    size: fit.candidate.bytes + fit.candidate.companionBytes,
    file: fit.candidate.id,
  };
}

type Suggestion = {
  name: string;
  repo: string;
  reason: string;
  label: string;
  size?: number;
  choice?: StarterChoice;
  unavailable?: boolean;
};

export function DiscoverGuide({
  api,
  host,
  settings,
  open,
}: {
  api: typeof request;
  host: HostSnapshot;
  settings?: HostSettings;
  open: (repo: string, option?: StarterChoice) => void;
}) {
  const [selection, select] = useState<{
    task: Task;
    bytes: number | null;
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
            const evidence = sizeEvidence(manifest, task, bytes);
            return {
              name,
              repo,
              reason,
              label: evidence.label,
              size: evidence.size,
              choice: evidence.file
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
              Number(Boolean(a.unavailable)) - Number(Boolean(b.unavailable)),
          ),
        });
    });
    return () => controller.abort();
  }, [api, selection]);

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
      {selection && !current && (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Checking starter models…
        </p>
      )}
      {current && (
        <>
          <ul aria-label="Starter models" className="mt-3 divide-y border-y">
            {current.map(({ repo, name, reason, label, size, choice }) => (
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
                    {size ? byteSize(size) + ' · ' : ''}
                    {label}
                  </span>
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
            ))}
          </ul>
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            {selection?.bytes === null
              ? 'No recent GPU reading. You can still review files.'
              : 'File sizes compared with available GPU memory at check time. Context and engine support aren’t checked here.'}
          </p>
        </>
      )}
    </section>
  );
}
