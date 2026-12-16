import { ArrowLeft, Boxes, Check, Copy, Share2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { usePortableLinkAction } from '@/hooks/use-portable-link-action';
import { PublisherAvatar } from '@/ModelCard';
import { ModelMetadata } from '@/model-summary';
import type { modelMetadata } from '@/model-summary-data';
import '@/repository-header.css';

export function ModelDetailHeader({
  title,
  fullName,
  publisher,
  avatar,
  metadata,
  status,
  returnTo,
  backLabel,
  metrics,
  link,
  actions,
  installed = false,
}: {
  title: string;
  fullName: string;
  publisher: string;
  avatar?: string;
  metadata: ReturnType<typeof modelMetadata>;
  status?: ReactNode;
  returnTo: string;
  backLabel: string;
  metrics?: ReactNode;
  link?: string;
  actions?: ReactNode;
  installed?: boolean;
}) {
  return (
    <header className="mb-6 space-y-4">
      <a className="back-link" href={'#/' + returnTo}>
        <ArrowLeft size={16} /> {backLabel}
      </a>
      <div
        className={
          installed ? 'repository-hero installed-hero' : 'repository-hero'
        }
      >
        <div className="repository-hero-identity">
          <span className="model-tile-icon" aria-hidden="true">
            <Boxes />
            {avatar && <PublisherAvatar key={avatar} url={avatar} />}
          </span>
          <div className="repository-hero-name">
            <p>{publisher}</p>
            <h1 title={fullName}>{title}</h1>
          </div>
          {status && <div className="repository-hero-badge">{status}</div>}
          <ModelMetadata metadata={metadata} />
        </div>
        <ModelDetailFooter
          key={link}
          metrics={metrics}
          link={link}
          actions={actions}
        />
      </div>
    </header>
  );
}

function ModelDetailFooter({
  metrics,
  link,
  actions,
}: {
  metrics?: ReactNode;
  link?: string;
  actions?: ReactNode;
}) {
  const { canShare, share, copy, status } = usePortableLinkAction(link);

  return (
    <>
      <div className="repository-hero-footer">
        {metrics}
        {(link || actions) && (
          <div className="repository-hero-actions">
            {canShare && (
              <Button
                type="button"
                aria-label="Share"
                title="Share Menagerie link"
                className="model-header-utility"
                variant="secondary"
                onClick={() => void share()}
              >
                <Share2 aria-hidden="true" />
                <span>Share</span>
              </Button>
            )}
            {link && (
              <Button
                type="button"
                aria-label="Copy"
                title="Copy Menagerie link"
                className="model-header-utility"
                variant="secondary"
                onClick={() => void copy()}
              >
                {status === 'copied' ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Copy aria-hidden="true" />
                )}
                <span>Copy</span>
              </Button>
            )}
            {actions}
          </div>
        )}
      </div>
      {link && (
        <>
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
      )}
    </>
  );
}
