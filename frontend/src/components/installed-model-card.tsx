import { lazy, Suspense, useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { repositoryReadme } from '@/contracts';
import { readApi } from '@/ui';

const SafeMarkdownArticle = lazy(() =>
  import('@/components/safe-markdown').then(({ SafeMarkdownArticle }) => ({
    default: SafeMarkdownArticle,
  })),
);

type Load =
  | { status: 'loading' }
  | { status: 'ready'; content: string | null }
  | { status: 'error' };

function PinnedReadme({ repo, revision }: { repo: string; revision: string }) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    const query = new URLSearchParams({ repo, revision });
    void readApi('/api/catalog/hf/readme?' + query, repositoryReadme).then(
      (result) => {
        if (!current) return;
        setLoad(
          result.repo === repo && result.revision === revision
            ? { status: 'ready', content: result.content }
            : { status: 'error' },
        );
      },
      () => {
        if (current) setLoad({ status: 'error' });
      },
    );
    return () => {
      current = false;
    };
  }, [repo, revision, attempt]);

  if (load.status === 'loading')
    return <p role="status">Loading model card…</p>;
  if (load.status === 'error')
    return (
      <Alert variant="destructive">
        <AlertTitle>Could not load the pinned model card.</AlertTitle>
        <AlertDescription>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setLoad({ status: 'loading' });
              setAttempt(attempt + 1);
            }}
          >
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    );
  if (!load.content?.trim())
    return <p>No model card is available for this revision.</p>;
  return (
    <Suspense fallback={<p role="status">Loading model card…</p>}>
      <SafeMarkdownArticle
        markdown={load.content}
        repo={repo}
        revision={revision}
      />
    </Suspense>
  );
}

export function InstalledModelCard({
  repo,
  revision,
}: {
  repo?: string | null;
  revision?: string | null;
}) {
  const pinned = Boolean(revision && /^[a-f0-9]{40}$/.test(revision));
  return (
    <Card className="max-w-4xl">
      <CardHeader>
        <CardTitle>Model card</CardTitle>
        <CardDescription>
          Publisher documentation, not runtime verification.
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        {repo && revision && pinned ? (
          <>
            <p className="text-sm text-muted-foreground">
              {repo} · Installed revision{' '}
              <code className="break-all">{revision}</code>
            </p>
            <PinnedReadme
              key={repo + ':' + revision}
              repo={repo}
              revision={revision}
            />
          </>
        ) : (
          <p>No pinned Hugging Face revision was recorded for this model.</p>
        )}
      </CardContent>
    </Card>
  );
}

const evidenceLabels = {
  'inference-test': 'Inference test',
  artifact: 'Model file metadata',
  tokenizer: 'Tokenizer metadata',
  'model-card': 'Publisher documentation',
  runtime: 'Engine report',
  user: 'User setting',
};

const capabilityLabels = {
  input_image: 'Image input',
  input_audio: 'Audio input',
  input_video: 'Video input',
  output_image: 'Image output',
  output_audio: 'Audio output',
  output_video: 'Video output',
  reasoning: 'Reasoning',
  tools: 'Tools',
  decisions: 'Typed decisions',
};

export function InstalledCapabilityEvidence({
  hints,
}: {
  hints?: import('@/types').DiscoveredCapabilities;
}) {
  const findings = hints?.findings;
  const recommendations = hints?.recommendations ?? [];
  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer font-medium">
        What Menagerie knows about this model
      </summary>
      {!findings && !recommendations.length && (
        <p className="mt-2 text-muted-foreground">
          No detailed capability metadata was recorded for these weights.
        </p>
      )}
      {findings && (
        <dl className="mt-2 space-y-2">
          {Object.entries(capabilityLabels).map(([key, name]) => {
            const finding = findings[key];
            const status = finding?.conflicting
              ? 'Sources disagree'
              : !finding || finding.status === 'unknown'
                ? 'Unknown'
                : finding.status === 'unsupported'
                  ? 'Not supported'
                  : finding.evidence.some(
                        ({ source }) => source === 'inference-test',
                      )
                    ? 'Verified by inference'
                    : 'Indicated by metadata';
            return (
              <div key={key}>
                <dt className="font-medium">{name}</dt>
                <dd className="text-muted-foreground">
                  {status}
                  {finding?.evidence.map((item, index) => (
                    <span key={index} className="block break-words">
                      {evidenceLabels[item.source]}: {item.detail}
                    </span>
                  ))}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
      {!!recommendations.length && (
        <>
          <h4 className="mt-3 font-medium">Publisher-recommended settings</h4>
          <p className="text-muted-foreground">
            For reference. These settings are not applied automatically.
          </p>
          <ul className="mt-1 space-y-1 text-muted-foreground">
            {recommendations.map((item, index) => (
              <li key={item.parameter + ':' + index} className="break-words">
                <code>{item.parameter}</code>: {item.value} · {item.detail}
              </li>
            ))}
          </ul>
        </>
      )}
    </details>
  );
}
