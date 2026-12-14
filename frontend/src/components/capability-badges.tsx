import {
  Brain,
  Eye,
  FileText,
  Wrench,
  AudioLines,
  Video,
  ListChecks,
  Volume2,
} from 'lucide-react';
import { InfoChip } from '@/components/label-patterns';
import type { DiscoveredCapabilities } from '@/types';

const capabilityIcons = {
  text: FileText,
  image: Eye,
  audio: AudioLines,
  video: Video,
  reasoning: Brain,
  tools: Wrench,
  'audio output': Volume2,
  'image output': Eye,
  'video output': Video,
  'typed decisions': ListChecks,
};
export function CapabilityBadge({
  name,
  showLabel = false,
}: {
  name: string;
  showLabel?: boolean;
}) {
  const Icon = capabilityIcons[name as keyof typeof capabilityIcons];
  const tone = /image|video/.test(name)
    ? 'vision'
    : /audio/.test(name)
      ? 'audio'
      : name === 'text'
        ? 'text'
        : 'neutral';
  return Icon ? (
    <InfoChip tone={tone} title={name} aria-label={name}>
      <Icon aria-hidden="true" />
      <span className={showLabel ? 'capitalize' : 'sr-only'}>{name}</span>
    </InfoChip>
  ) : null;
}
export function CapabilityBadges({
  hints,
  showLabels = false,
}: {
  hints?: DiscoveredCapabilities;
  showLabels?: boolean;
}) {
  const reasoning =
    typeof hints?.reasoning === 'object'
      ? hints.reasoning.supported
      : hints?.reasoning;
  const names = [
    ...new Set([
      ...(hints?.input || []),
      ...['audio', 'image', 'video']
        .filter((mode) => hints?.output?.includes(mode))
        .map((mode) => mode + ' output'),
      ...(hints?.decision_model ? ['typed decisions'] : []),
      ...(reasoning ? ['reasoning'] : []),
      ...(hints?.tools ? ['tools'] : []),
    ]),
  ];
  return (
    <div className="catalog-chips" aria-label="Detected capabilities">
      {names.map((name) => (
        <CapabilityBadge key={name} name={name} showLabel={showLabels} />
      ))}
    </div>
  );
}
