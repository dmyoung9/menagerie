import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { Field, api, message, number } from './ui';
import * as d from './decode';
import type { Deployment } from './types';

const result = d.object({
  deployment_id: d.string,
  reply: d.nullable(d.string),
  status: d.oneOf('complete', 'partial', 'failed'),
  first_text_ms: d.nullable(d.number),
  native_decode_tokens_per_s: d.nullable(d.number),
  output_tokens: d.nullable(d.number),
  quality: d.nullable(
    d.object({ correct: d.number, scored: d.number, attempted: d.number }),
  ),
});
const comparison = d.object({ targets: d.array(result) });
type Result = ReturnType<typeof result>;
type Workload = 'prompt' | 'quality' | 'generation';

function eligible(deployment: Deployment) {
  return (
    deployment.enabled &&
    deployment.state === 'READY' &&
    deployment.lifecycle?.serving !== false &&
    !deployment.draining &&
    (!deployment.engine_pool ||
      deployment.runtime_observation?.residency === 'resident')
  );
}

export function CompareDeployments({
  deployments,
}: {
  deployments: Deployment[];
}) {
  const [left, setLeft] = useState('');
  const [right, setRight] = useState('');
  const [workload, setWorkload] = useState<Workload>('prompt');
  const [prompt, setPrompt] = useState('');
  const [result, setResult] = useState<{
    label: string;
    rows: [Result, Result];
    names: [string, string];
  }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const run = useRef<AbortController | null>(null);
  useEffect(() => () => run.current?.abort(), []);
  const ready = deployments.filter(eligible);
  const pickA = left
    ? ready.find((row) => row.id === left)
    : ready.find((row) => row.id !== right);
  const pickB = right
    ? ready.find((row) => row.id === right && row.id !== pickA?.id)
    : ready.find((row) => row.id !== pickA?.id);
  const canRun =
    pickA &&
    pickB &&
    !pickA.inflight &&
    !pickB.inflight &&
    (workload !== 'prompt' || !!prompt.trim());
  return (
    <section aria-labelledby="compare-title" className="grid gap-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="compare-title" className="text-lg font-semibold">
            Compare models
          </h2>
          <p className="text-sm text-muted-foreground">
            Try the same input on two loaded deployments, one at a time. Runs
            locally and doesn’t save a conversation.
          </p>
        </div>
        <Button
          variant="outline"
          nativeButton={false}
          render={<a href="#/deployments" />}
        >
          Back
        </Button>
      </div>
      {(ready.length < 2 || !pickA || !pickB) && (
        <p role="status" className="rounded-md border p-3 text-sm">
          Load two enabled deployments and wait until both models are ready.
          Compare won’t load or swap models for you.
        </p>
      )}
      <form
        className="grid gap-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canRun || run.current) return;
          const controller = new AbortController();
          run.current = controller;
          setResult(undefined);
          setError('');
          setBusy(true);
          try {
            const ids = [pickA.id, pickB.id];
            const value = comparison(
              await api(
                '/api/benchmarks/compare',
                {
                  deployment_ids: ids,
                  ...(workload === 'prompt'
                    ? { prompt: prompt.trim() }
                    : { suite: workload }),
                },
                controller.signal,
              ),
            );
            const a = value.targets.find(
              (item) => item.deployment_id === pickA.id,
            );
            const b = value.targets.find(
              (item) => item.deployment_id === pickB.id,
            );
            if (!a || !b || value.targets.length !== 2)
              throw new Error('Result did not match the selected deployments.');
            if (!controller.signal.aborted)
              setResult({
                label:
                  workload === 'prompt'
                    ? 'Prompt comparison'
                    : workload === 'quality'
                      ? 'Task checks'
                      : 'Generation benchmark',
                rows: [a, b],
                names: [pickA.name, pickB.name],
              });
          } catch (problem) {
            setError(
              controller.signal.aborted
                ? 'Comparison cancelled.'
                : message(problem),
            );
          } finally {
            setBusy(false);
            run.current = null;
          }
        }}
      >
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(
            [
              ['First deployment', pickA, pickB, setLeft],
              ['Second deployment', pickB, pickA, setRight],
            ] as const
          ).map(([label, selected, other, set]) => (
            <Field label={label} key={label}>
              <NativeSelect
                disabled={busy || ready.length < 2}
                value={selected?.id ?? ''}
                onChange={(event) => set(event.target.value)}
              >
                <NativeSelectOption value="" disabled>
                  Select a loaded deployment
                </NativeSelectOption>
                {ready.map((row) => (
                  <NativeSelectOption
                    key={row.id}
                    value={row.id}
                    disabled={row.id === other?.id}
                  >
                    {row.name}
                    {row.inflight ? ' · Busy' : ''}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
          ))}
        </div>
        <Field label="Workload">
          <NativeSelect
            disabled={busy}
            value={workload}
            onChange={(event) => setWorkload(event.target.value as Workload)}
          >
            <NativeSelectOption value="prompt">My prompt</NativeSelectOption>
            <NativeSelectOption value="quality">Task checks</NativeSelectOption>
            <NativeSelectOption value="generation">
              Generation benchmark
            </NativeSelectOption>
          </NativeSelect>
        </Field>
        {workload === 'prompt' ? (
          <Field label="Prompt">
            <Textarea
              maxLength={2048}
              disabled={busy}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="Ask both models the same question…"
            />
          </Field>
        ) : (
          <p className="text-sm text-muted-foreground">
            {workload === 'quality'
              ? 'Runs short prompts with checkable answers. Scores are for these tasks, not a general model ranking.'
              : 'Measures generation timing. This run does not score answer quality.'}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={busy || !canRun} type="submit">
            Run comparison
          </Button>
          {busy && (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => run.current?.abort()}
              >
                Cancel
              </Button>
              <span role="status" className="text-sm text-muted-foreground">
                Running comparison…
              </span>
            </>
          )}
          {!busy && (pickA?.inflight || pickB?.inflight) ? (
            <span role="status" className="text-sm text-muted-foreground">
              Wait for the selected deployments to finish their active requests.
            </span>
          ) : null}
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </form>
      {result && (
        <section
          aria-label={result.label}
          className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2"
        >
          {result.rows.map((row, index) => (
            <Card key={row.deployment_id} className="min-w-0">
              <CardHeader>
                <CardTitle>{result.names[index]}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-3">
                <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                  <div>
                    <dt>First visible token</dt>
                    <dd>
                      {row.first_text_ms === null
                        ? 'Unavailable'
                        : number(row.first_text_ms, 0) + ' ms'}
                    </dd>
                  </div>
                  <div>
                    <dt>Decode speed</dt>
                    <dd>
                      {row.native_decode_tokens_per_s === null
                        ? 'Unavailable'
                        : number(row.native_decode_tokens_per_s) + ' tok/s'}
                    </dd>
                  </div>
                  <div>
                    <dt>Output tokens</dt>
                    <dd>{row.output_tokens ?? 'Unavailable'}</dd>
                  </div>
                  {row.quality && (
                    <div>
                      <dt>Task checks passed</dt>
                      <dd>
                        {row.quality.correct} / {row.quality.scored} scored (
                        {row.quality.attempted} attempts)
                      </dd>
                    </div>
                  )}
                </dl>
                {row.reply && (
                  <pre className="max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {row.reply}
                  </pre>
                )}
                {row.status !== 'complete' && (
                  <p className="text-sm text-muted-foreground">
                    {row.status === 'partial'
                      ? 'Only part of the workload completed.'
                      : 'This deployment did not complete the workload.'}
                  </p>
                )}
              </CardContent>
            </Card>
          ))}
        </section>
      )}
    </section>
  );
}
