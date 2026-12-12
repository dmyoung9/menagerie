import {
  ArrowLeft,
  Boxes,
  Check,
  Copy,
  ExternalLink,
  Share2,
} from 'lucide-react';
import { useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { PublisherAvatar } from './ModelCard';
import { ModelMetadata, ModelMetrics } from './model-summary';
import { modelMetadata, publisherAvatarUrl } from './model-summary-data';
import { modelLinks, portableLink } from './share-links';
import { copyLink } from '@/lib/copy-link';
import type { RepositoryManifest } from './types';
import './repository-header.css';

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
    <header className="mb-6 space-y-4">
      <a className="back-link" href={'#/' + returnTo}>
        <ArrowLeft size={16} />{' '}
        {returnTo === 'models/discover' ? 'Back to Discover' : 'Back to models'}
      </a>
      <div className="repository-hero">
        <div className="repository-hero-identity">
          <span className="model-tile-icon" aria-hidden="true">
            <Boxes />
            {avatar && <PublisherAvatar key={avatar} url={avatar} />}
          </span>
          <div className="repository-hero-name">
            <p>{model ? publisher : 'Hugging Face'}</p>
            <h1 title={repo}>{model || repo}</h1>
          </div>
          {manifest?.gated && (
            <div className="repository-hero-badge">
              <SignInRequiredBadge />
            </div>
          )}
          <ModelMetadata metadata={modelMetadata(summary)} />
        </div>
        {links && (
          <RepositoryHeroFooter
            key={links.path}
            summary={summary}
            link={portableLink(links.path)}
            huggingFace={links.huggingFace}
          />
        )}
        {!links && (
          <div className="repository-hero-footer">
            <ModelMetrics row={summary} />
          </div>
        )}
      </div>
    </header>
  );
}

function RepositoryHeroFooter({
  summary,
  link,
  huggingFace,
}: {
  summary: Parameters<typeof ModelMetrics>[0]['row'];
  link: string;
  huggingFace: string;
}) {
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');

  const [shareFailed, setShareFailed] = useState(false);
  // Web Share does not accept a custom protocol in the URL field.
  const data = { text: link };
  const canShare =
    !shareFailed &&
    typeof navigator.share === 'function' &&
    (typeof navigator.canShare !== 'function' || navigator.canShare(data));
  const label = canShare ? 'Share' : 'Copy';
  const ActionIcon = canShare ? Share2 : Copy;

  async function shareOrCopy() {
    setStatus('ready');
    if (canShare) {
      try {
        await navigator.share(data);
        return;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError')
          return;
        setShareFailed(true);
      }
    }
    try {
      await copyLink(link);
      setStatus('copied');
    } catch {
      setStatus('manual');
    }
  }

  return (
    <>
      <div className="repository-hero-footer">
        <ModelMetrics row={summary} />
        <div className="repository-hero-actions">
          <Button
            type="button"
            aria-label={label}
            title={canShare ? label : 'Copy Menagerie link'}
            variant="secondary"
            onClick={() => void shareOrCopy()}
          >
            {status === 'copied' ? (
              <Check aria-hidden="true" />
            ) : (
              <ActionIcon aria-hidden="true" />
            )}
            <span>{label}</span>
          </Button>
          <a
            className={buttonVariants({ variant: 'outline' })}
            href={huggingFace}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="HuggingFace"
            title="HuggingFace"
          >
            <ExternalLink aria-hidden="true" />
            <span>HuggingFace</span>
          </a>
        </div>
      </div>
      <span role="status" className="sr-only">
        {status === 'copied' ? 'Link copied' : ''}
      </span>
      {status === 'manual' && (
        <Input
          className="mt-2"
          aria-label="Select and copy Menagerie link"
          value={link}
          readOnly
          onFocus={(event) => event.currentTarget.select()}
        />
      )}
    </>
  );
}
