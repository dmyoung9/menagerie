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
