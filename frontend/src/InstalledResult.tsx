import { Boxes, Server } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { StatusBadge } from '@/components/label-patterns';
import { Button } from '@/components/ui/button';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from '@/components/ui/drawer';
import { RepositoryFitBadge } from '@/components/repository-fit-badge';
import { useIsMobile } from '@/hooks/use-mobile';
import { PublisherAvatar } from './ModelCard';
import { ModelMetadata, ModelMetrics } from './model-summary';
import { installedModelSummary, quantLabel } from './installed-model-summary';
import {
  installedWeightFit,
  type RepositoryWeightFitOptions,
} from './variant-fit';
import { byteSize } from './variants';
import type { Artifact, HostSnapshot } from './types';
import './catalog.css';

export function InstalledResult({
  motionKey,
  models,
  deploymentCount,
  host,
  fitOptions,
  openDetails,
  deploy,
}: {
  models: Artifact[];
  deploymentCount: number;
  host?: HostSnapshot;
  motionKey?: string;
  fitOptions?: RepositoryWeightFitOptions;
  openDetails: (id: string) => void;
  deploy: (id: string) => void;
}) {
  const id = useId();
  const {
    installed,
    representative,
    modelId,
    name,
    publisherName,
    avatar,
    summary,
    metadata,
    quantizationCount,
    missing,
  } = installedModelSummary(models);
  const describedBy = [
    metadata.taskLabel || metadata.formats.length ? id + '-meta' : '',
    id + '-metrics',
    missing ? id + '-storage' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className="discover-result installed-result"
      role="group"
      aria-label={modelId}
      data-model-card=""
      data-make-room-item={motionKey}
    >
      <a
        className="installed-result-link"
        href={'#/models/installed/' + representative.id}
        aria-label={'Open ' + modelId}
        aria-describedby={describedBy}
        onClick={(event) => {
          if (
            event.button ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          openDetails(representative.id);
        }}
      >
        <div className="model-tile-heading discover-result-heading">
          <span className="model-tile-icon" aria-hidden="true">
            <Boxes />
            {avatar && <PublisherAvatar key={avatar} url={avatar} />}
          </span>
          <div className="model-tile-identity">
            <span className="model-tile-source break-all">{publisherName}</span>
            <h2 className="model-tile-title" title={modelId}>
              {name}
            </h2>
            {missing > 0 && (
              <div className="model-tile-badge" id={id + '-storage'}>
                <StatusBadge tone="warning">
                  {installed.length ? 'Some files missing' : 'Files missing'}
                </StatusBadge>
              </div>
            )}
          </div>
          <ModelMetadata metadata={metadata} id={id + '-meta'} />
        </div>
        <ModelMetrics
          row={summary}
          id={id + '-metrics'}
          quantizationCount={quantizationCount}
          deploymentCount={deploymentCount}
        />
      </a>
      {installed.length > 0 && (
        <InstalledDeployAction
          models={installed}
          host={host}
          fitOptions={fitOptions}
          deploy={deploy}
          className="installed-result-deploy"
        />
      )}
    </div>
  );
}

export function InstalledDeployAction({
  models,
  host,
  fitOptions,
  deploy,
  className,
}: {
  models: Artifact[];
  host?: HostSnapshot;
  fitOptions?: RepositoryWeightFitOptions;
  deploy: (id: string) => void;
  className?: string;
}) {
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const choice = useRef<string | null>(null);
  if (!models.length) return null;
  if (models.length === 1)
    return (
      <Button
        className={className}
        type="button"
        onClick={() => deploy(models[0].id)}
      >
        <Server aria-hidden="true" /> Deploy model
      </Button>
    );
  return (
    <Drawer
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(next) => {
        if (!next && choice.current) {
          const id = choice.current;
          choice.current = null;
          if (models.some((model) => model.id === id)) deploy(id);
        }
      }}
      swipeDirection={mobile ? 'down' : 'right'}
    >
      <DrawerTrigger render={<Button className={className} type="button" />}>
        <Server aria-hidden="true" /> Deploy model
      </DrawerTrigger>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>Choose installed weights</DrawerTitle>
          <DrawerDescription>
            Pick which weights to use for this deployment.
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-3">
          {models.map((model) => {
            const fit = installedWeightFit(model, host, fitOptions);
            return (
              <Button
                key={model.id}
                type="button"
                variant="ghost"
                className="h-auto min-h-11 w-full flex-wrap justify-between gap-2 whitespace-normal px-3 py-2 text-start"
                onClick={() => {
                  choice.current = model.id;
                  setOpen(false);
                }}
              >
                <span className="min-w-0 wrap-anywhere">{model.name}</span>
                <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <RepositoryFitBadge
                    quant={quantLabel(model) || 'Unknown quant'}
                    estimate={fit.kind}
                    reason={fit.reason}
                    showUnavailable
                  />
                  {model.size_bytes != null && byteSize(model.size_bytes)}
                </span>
              </Button>
            );
          })}
        </div>
        <DrawerFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
