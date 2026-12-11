import { useState } from 'react';
import * as d from '../decode';
import type { Artifact } from '../types';
import { readApi } from '../ui';

const updateResult = d.object({
  status: d.oneOf(
    'up_to_date',
    'available',
    'review_required',
    'pinned',
    'could_not_check',
  ),
  reason: d.nullable(d.string),
  ref: d.nullable(d.string),
  installed_revision: d.nullable(d.string),
  upstream_revision: d.nullable(d.string),
  files: d.array(
    d.object({
      name: d.string,
      status: d.oneOf('unchanged', 'changed', 'missing', 'unverified'),
      size_bytes: d.nullable(d.number),
    }),
  ),
  reuse_bytes: d.nullable(d.number),
  download_bytes: d.nullable(d.number),
});

export type Result = ReturnType<typeof updateResult>;
export const installedModelUpdateKey = (model: Artifact) =>
  JSON.stringify([
    model.id,
    model.repo,
    model.source_revision,
    model.upstream_ref,
  ]);

export function useInstalledModelUpdates() {
  const [results, setResults] = useState<Record<string, Result | undefined>>(
    {},
  );
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<{
    model: Artifact;
    result: Result;
  } | null>(null);

  async function check(models: Artifact[], compareMain = false) {
    if (busy) return;
    setBusy(true);
    setResults((current) => {
      const next = { ...current };
      for (const model of models) delete next[installedModelUpdateKey(model)];
      return next;
    });
    try {
      // Each check does remote metadata I/O. Do not flood the Hub or the daemon
      // when a library contains many installed revisions.
      for (const model of models) {
        let result: Result;
        try {
          result = await readApi(
            `/api/models/${encodeURIComponent(model.id)}/upstream-update${compareMain ? '?compare_main=true' : ''}`,
            updateResult,
          );
        } catch {
          result = {
            status: 'could_not_check',
            reason: 'The model update check did not finish. Try again.',
            ref: null,
            installed_revision: model.source_revision ?? null,
            upstream_revision: null,
            files: [],
            reuse_bytes: null,
            download_bytes: null,
          };
        }
        setResults((current) => ({
          ...current,
          [installedModelUpdateKey(model)]: result,
        }));
      }
    } finally {
      setBusy(false);
    }
  }

  return { busy, results, check, review, setReview };
}
