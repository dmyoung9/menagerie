import { ExternalLink } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import { ModelDetailHeader } from '@/components/model-detail-header';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { ModelMetrics } from './model-summary';
import { modelMetadata, publisherAvatarUrl } from './model-summary-data';
import { modelLinks, portableLink } from './share-links';
import type { RepositoryManifest } from './types';

export function RepositoryHeader({
  repo,
  revision,
  manifest,
  returnTo,
}: {
  repo: string;
  revision?: string | null;
  manifest: RepositoryManifest | null;
  returnTo: string;
}) {
  const [publisher, model] = repo.split('/', 2);
  const avatar = publisherAvatarUrl(publisher, model);
  const formats = new Set<string>();
  for (const group of manifest?.groups ?? []) {
    if (
      group.kind === 'gguf_split' ||
      (group.kind === 'standalone' && /\.gguf$/i.test(group.name))
    ) {
      formats.add('GGUF');
    }
    if (group.kind === 'safetensors') formats.add('Safetensors');
  }
  const summary = { id: repo, ...manifest, formats: [...formats] };
  const links = modelLinks(repo, revision);
  return (
    <ModelDetailHeader
      title={model || repo}
      fullName={repo}
      publisher={model ? publisher : 'Hugging Face'}
      avatar={avatar}
      metadata={modelMetadata(summary)}
      status={manifest?.gated ? <SignInRequiredBadge /> : undefined}
      returnTo={returnTo}
      backLabel={
        returnTo === 'models/discover' ? 'Back to Discover' : 'Back to models'
      }
      metrics={<ModelMetrics row={summary} />}
      link={links ? portableLink(links.path) : undefined}
      actions={
        links && (
          <a
            className={
              buttonVariants({ variant: 'outline' }) + ' model-header-utility'
            }
            href={links.huggingFace}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="HuggingFace"
            title="HuggingFace"
          >
            <ExternalLink aria-hidden="true" />
            <span>HuggingFace</span>
          </a>
        )
      }
    />
  );
}
