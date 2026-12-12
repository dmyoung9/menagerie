import { Boxes, ChevronRight, Download, Heart, Workflow } from 'lucide-react';
import { useId, useState } from 'react';
import { PublisherAvatar } from './ModelCard';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { carbonTaskPaths, hubTaskLabels } from './discover-task-data';
import { repoPath } from './navigation';
import type { CatalogModel } from './types';
import { parameterSize } from './variants';

const compact = new Intl.NumberFormat(undefined, {
  notation: 'compact',
  maximumFractionDigits: 1,
});
const fullNumber = new Intl.NumberFormat();

function TaskIcon({ task }: { task: string }) {
  const paths = Object.hasOwn(carbonTaskPaths, task)
    ? carbonTaskPaths[task]
    : undefined;
  if (!paths?.length) return <Workflow aria-hidden="true" />;
  return (
    <svg viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      {paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}

function ParameterIcon() {
  return (
    <svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      {[
        [2, 8],
        [5, 8],
        [8, 8],
        [5, 5],
        [8, 5],
        [8, 2],
      ].map(([x, y]) => (
        <rect key={x + ':' + y} x={x} y={y} width="1.6" height="1.6" />
      ))}
    </svg>
  );
}

function formatTags(row: CatalogModel) {
  return ['GGUF', 'Safetensors', 'MLX', 'AWQ', 'GPTQ', 'FP8'].filter(
    (tag) =>
      row.tags?.some((value) => value.toLowerCase() === tag.toLowerCase()) ||
      new RegExp(`(?:^|[-_/])${tag}(?:$|[-_/])`, 'i').test(row.id),
  );
}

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
  const avatar =
    modelName && /^[a-z0-9][a-z0-9_-]*$/i.test(publisher)
      ? 'https://huggingface.co/api/avatars/' + encodeURIComponent(publisher)
      : undefined;
  const task = row.pipeline_tag || '';
  const taskLabel = Object.hasOwn(hubTaskLabels, task)
    ? hubTaskLabels[task as keyof typeof hubTaskLabels]
    : undefined;
  const formats = formatTags(row);
  const params = parameterSize(modelName || row.id);
  const href =
    '#/' +
    repoPath(row.id, { revision, returnTo: 'models/discover', view: 'about' });

  const hasMeta = Boolean(
    taskLabel || formats.length || row.capabilities?.decision_model,
  );
  const describedBy = [
    row.gated ? id + '-gate' : '',
    hasMeta ? id + '-meta' : '',
    id + '-metrics',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div role="group" aria-label={row.id} data-model-card="">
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
          {taskLabel || formats.length || row.capabilities?.decision_model ? (
            <div className="discover-result-meta" id={id + '-meta'}>
              {taskLabel && (
                <span
                  className="discover-task"
                  title={'Hugging Face task: ' + taskLabel}
                >
                  <TaskIcon task={task} /> {taskLabel}
                </span>
              )}
              {formats.map((format) => (
                <span key={format} className="discover-format">
                  {format}
                </span>
              ))}
              {row.capabilities?.decision_model && (
                <span className="discover-format">Typed decisions</span>
              )}
            </div>
          ) : null}
        </div>
        <div className="discover-result-footer">
          <div className="discover-result-metrics" id={id + '-metrics'}>
            {params !== 'Unspecified' && (
              <span
                data-metric="parameters"
                title={params + ' parameters (from model name)'}
              >
                <ParameterIcon /> {params}
                <span className="sr-only"> parameters</span>
              </span>
            )}
            {row.likes != null && (
              <span
                data-metric="likes"
                title={fullNumber.format(row.likes) + ' likes'}
              >
                <Heart aria-hidden="true" /> {compact.format(row.likes)}{' '}
                <span className="sr-only">likes</span>
              </span>
            )}
            {row.downloads != null && (
              <span
                data-metric="downloads"
                title={fullNumber.format(row.downloads) + ' downloads'}
              >
                <Download aria-hidden="true" /> {compact.format(row.downloads)}{' '}
                <span className="sr-only">downloads</span>
              </span>
            )}
          </div>
          <span className="discover-result-chevron" aria-hidden="true">
            <ChevronRight />
          </span>
        </div>
      </a>
    </div>
  );
}
