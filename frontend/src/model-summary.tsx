import { ModelFormatChip } from '@/components/model-format-chip';
import { InfoChip } from '@/components/label-patterns';
import { Download, Heart, Layers, Server, Workflow } from 'lucide-react';
import { carbonTaskPaths } from './discover-task-data';
import type { modelMetadata, ModelSummary } from './model-summary-data';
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

export function ModelMetadata({
  metadata,
  id,
}: {
  metadata: ReturnType<typeof modelMetadata>;
  id?: string;
}) {
  const { task, taskLabel, formats, decision } = metadata;
  if (!taskLabel && !formats.length && !decision) return null;
  const tone =
    task.includes('vision') || task.includes('image') || task.includes('video')
      ? 'vision'
      : task.includes('audio') || task.includes('speech')
        ? 'audio'
        : 'text';
  return (
    <div className="discover-result-meta" id={id}>
      {taskLabel && (
        <InfoChip tone={tone} title={'Hugging Face task: ' + taskLabel}>
          <TaskIcon task={task} /> {taskLabel}
        </InfoChip>
      )}
      {formats.map((format) => (
        <ModelFormatChip key={format} format={format} />
      ))}
      {decision && <InfoChip>Typed decisions</InfoChip>}
    </div>
  );
}

export function ModelMetrics({
  row,
  id,
  quantizationCount,
  deploymentCount,
}: {
  row: ModelSummary;
  id?: string;
  quantizationCount?: number;
  deploymentCount?: number;
}) {
  const params = parameterSize(row.id.split('/').at(-1) || row.id);
  return (
    <div className="discover-result-metrics" id={id}>
      {params !== 'Unspecified' && (
        <span
          data-metric="parameters"
          title={params + ' parameters (from model name)'}
        >
          <ParameterIcon /> {params}
          <span className="sr-only"> parameters</span>
        </span>
      )}
      {quantizationCount != null && (
        <span
          data-metric="quantizations"
          title={
            quantizationCount +
            (quantizationCount === 1
              ? ' installed quantization'
              : ' installed quantizations')
          }
        >
          <Layers aria-hidden="true" /> {fullNumber.format(quantizationCount)}
          <span className="sr-only">
            {quantizationCount === 1
              ? ' installed quantization'
              : ' installed quantizations'}
          </span>
        </span>
      )}
      {deploymentCount != null && (
        <span
          data-metric="deployments"
          title={
            deploymentCount +
            (deploymentCount === 1 ? ' deployment' : ' deployments')
          }
        >
          <Server aria-hidden="true" /> {fullNumber.format(deploymentCount)}
          <span className="sr-only">
            {deploymentCount === 1 ? ' deployment' : ' deployments'}
          </span>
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
  );
}
