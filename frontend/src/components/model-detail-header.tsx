import { ArrowLeft, Boxes, Check, Copy, Share2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { copyLink } from '@/lib/copy-link';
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
  const [status, setStatus] = useState<'ready' | 'copied' | 'manual'>('ready');
  const [shareFailed, setShareFailed] = useState(false);
  // Web Share does not accept a custom protocol in the URL field.
  const data = { text: link };
  const canShare =
    !!link &&
    !shareFailed &&
    typeof navigator.share === 'function' &&
    (typeof navigator.canShare !== 'function' || navigator.canShare(data));
  const label = canShare ? 'Share' : 'Copy';
  const ActionIcon = canShare ? Share2 : Copy;

  async function shareOrCopy() {
    if (!link) return;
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
        {metrics}
        {(link || actions) && (
          <div className="repository-hero-actions">
            {link && (
              <Button
                type="button"
                aria-label={label}
                title={canShare ? label : 'Copy Menagerie link'}
                className="model-header-utility"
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
