import { Boxes, ChevronRight } from 'lucide-react';
import { useId, useState } from 'react';
import { PublisherAvatar } from './ModelCard';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { ModelMetadata, ModelMetrics } from './model-summary';
import { modelMetadata, publisherAvatarUrl } from './model-summary-data';
import { repoPath } from './navigation';
import type { CatalogModel } from './types';

export function DiscoverResult({
  row,
  revision,
}: {
  row: CatalogModel;
  revision?: string;
}) {
  const id = useId();
  const [touchPressed, setTouchPressed] = useState(false);
  const [publisher, modelName] = row.id.split('/', 2);
  const avatar = publisherAvatarUrl(publisher, modelName);
  const metadata = modelMetadata(row);
  const href =
    '#/' +
    repoPath(row.id, { revision, returnTo: 'models/discover', view: 'about' });

  const hasMeta = Boolean(
    metadata.taskLabel || metadata.formats.length || metadata.decision,
  );
  const describedBy = [
    row.gated ? id + '-gate' : '',
    hasMeta ? id + '-meta' : '',
    id + '-metrics',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      role="group"
      aria-label={row.id}
      data-model-card=""
      data-make-room-item={row.id}
    >
      <a
        className="discover-result"
        href={href}
        aria-label={'Open ' + row.id}
        aria-describedby={describedBy}
        data-touch-pressed={touchPressed || undefined}
        onPointerDown={(event) => {
          if (event.pointerType === 'touch') setTouchPressed(true);
        }}
        onPointerUp={() => setTouchPressed(false)}
        onPointerCancel={() => setTouchPressed(false)}
        onBlur={() => setTouchPressed(false)}
        onContextMenu={(event) => {
          if (window.matchMedia('(hover: none)').matches) {
            // Keep the feedback when the native long-press menu opens.
            // Do not prevent the menu or turn the hold into navigation.
            event.currentTarget.focus({ preventScroll: true });
          }
        }}
      >
        <div className="model-tile-heading discover-result-heading">
          <span className="model-tile-icon" aria-hidden="true">
            <Boxes />
            {avatar && <PublisherAvatar key={avatar} url={avatar} />}
          </span>
          <div className="model-tile-identity">
            <span className="model-tile-source break-all">
              {modelName ? publisher : 'Hugging Face'}
            </span>
            <h2 className="model-tile-title" title={row.id}>
              {modelName || row.id}
            </h2>
            {row.gated && (
              <div className="model-tile-badge" id={id + '-gate'}>
                <SignInRequiredBadge />
              </div>
            )}
          </div>
          <ModelMetadata metadata={metadata} id={id + '-meta'} />
        </div>
        <div className="discover-result-footer">
          <ModelMetrics row={row} id={id + '-metrics'} />
          <span className="discover-result-chevron" aria-hidden="true">
            <ChevronRight />
          </span>
        </div>
      </a>
    </div>
  );
}
