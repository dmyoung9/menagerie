import { useState, type ReactNode } from 'react';
import {
  ArrowUpRight,
  AudioLines,
  Brain,
  Boxes,
  Eye,
  FileText,
  ListChecks,
  Video,
  Wrench,
} from 'lucide-react';
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardFooter,
} from '@/components/ui/card';
import { buttonVariants } from '@/components/ui/button';
import type { DiscoveredCapabilities } from './types';
import './catalog.css';

type ModelFact = { label: string; value: ReactNode };

const modalities = {
  text: { icon: FileText, tone: 'text' },
  image: { icon: Eye, tone: 'vision' },
  video: { icon: Video, tone: 'vision' },
  audio: { icon: AudioLines, tone: 'audio' },
} as const;

function detectedCapabilities(hints: DiscoveredCapabilities[]) {
  const has = (direction: 'input' | 'output', modality: string) =>
    hints.some((hint) => hint[direction]?.includes(modality));

  return [
    ...Object.entries(modalities).flatMap(([modality, { icon, tone }]) => {
      if (modality === 'text')
        return has('input', modality) || has('output', modality)
          ? [{ label: 'Text', icon, tone }]
          : [];
      const name = modality[0].toUpperCase() + modality.slice(1);
      return (['input', 'output'] as const)
        .filter((direction) => has(direction, modality))
        .map((direction) => ({ label: name + ' ' + direction, icon, tone }));
    }),
    ...(hints.some((hint) =>
      typeof hint.reasoning === 'object'
        ? hint.reasoning.supported
        : hint.reasoning,
    )
      ? [{ label: 'Reasoning', icon: Brain, tone: 'neutral' as const }]
      : []),
    ...(hints.some((hint) => hint.tools)
      ? [{ label: 'Tools', icon: Wrench, tone: 'neutral' as const }]
      : []),
    ...(hints.some((hint) => hint.decision_model)
      ? [
          {
            label: 'Typed decisions',
            icon: ListChecks,
            tone: 'neutral' as const,
          },
        ]
      : []),
  ];
}

const accents = [
  { tone: 'vision', icon: Eye },
  { tone: 'audio', icon: AudioLines },
  { tone: 'text', icon: FileText },
] as const;

function PublisherAvatar({ url }: { url: string }) {
  const [loaded, setLoaded] = useState(false);

  return (
    <img
      alt=""
      src={url}
      width={40}
      height={40}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      crossOrigin="anonymous"
      className="model-tile-avatar"
      aria-hidden="true"
      style={{ visibility: loaded ? 'visible' : 'hidden' }}
      onLoad={() => setLoaded(true)}
      onError={() => setLoaded(false)}
    />
  );
}

export function ModelCard({
  name,
  displayName = name,
  avatarUrl,
  source,
  facts,
  hints = [],
  url,
  status,
  actions,
  shortcuts,
}: {
  name: string;
  displayName?: string;
  avatarUrl?: string;
  source: string;
  facts: ModelFact[];
  hints?: DiscoveredCapabilities[];
  url?: string;
  status?: ReactNode;
  actions: ReactNode;
  shortcuts?: ReactNode;
}) {
  const capabilities = detectedCapabilities(hints);
  const accent = accents.find(({ tone }) =>
    capabilities.some((capability) => capability.tone === tone),
  );
  const Icon = accent?.icon ?? Boxes;

  return (
    <Card
      className="model-tile"
      role="group"
      aria-label={name}
      data-model-card=""
    >
      <CardHeader className="model-tile-heading">
        <span className="model-tile-icon" data-tone={accent?.tone ?? 'neutral'}>
          <Icon aria-hidden="true" />
          {avatarUrl && <PublisherAvatar key={avatarUrl} url={avatarUrl} />}
        </span>
        <div className="model-tile-identity">
          <div className="model-tile-byline">
            <div className="model-tile-source break-all">{source}</div>
            {status && <div className="model-tile-badge">{status}</div>}
          </div>
          <CardTitle className="model-tile-title" title={name}>
            {displayName}
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent className="min-w-0">
        <dl className="model-tile-facts">
          {facts.map(({ label, value }) => (
            <div key={label} className="model-tile-spec">
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
          <div className="model-tile-spec">
            <dt>Capabilities</dt>
            <dd>
              {capabilities.length ? (
                <ul
                  className="model-tile-capabilities"
                  aria-label="Model capabilities"
                >
                  {capabilities.map(({ label, icon: CapabilityIcon, tone }) => (
                    <li
                      className="model-tile-chip"
                      data-tone={tone}
                      key={label}
                    >
                      <CapabilityIcon aria-hidden="true" />
                      {label}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="model-tile-source">Not listed</span>
              )}
            </dd>
          </div>
        </dl>
      </CardContent>
      <CardFooter className="model-tile-footer">
        <div className="model-tile-actions">{actions}</div>
        {(shortcuts || url) && (
          <div className="model-tile-shortcuts">
            {shortcuts}
            {url && (
              <a
                className={buttonVariants({
                  variant: 'ghost',
                  size: 'icon-lg',
                })}
                href={url}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${name} supplier page`}
                title="Open on Hugging Face"
              >
                <ArrowUpRight aria-hidden="true" />
              </a>
            )}
          </div>
        )}
      </CardFooter>
    </Card>
  );
}
