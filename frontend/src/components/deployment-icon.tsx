import { useState } from 'react';
import {
  AudioLines,
  CodeXml,
  CircleMinus,
  Eye,
  FlaskConical,
  MessagesSquare,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SettingsSection } from '@/components/settings-section';
import { api, message } from '../ui';
import type { Deployment } from '../types';

const icons = [
  { id: null, label: 'Default', Icon: CircleMinus },
  { id: 'code', label: 'Code', Icon: CodeXml },
  { id: 'conversation', label: 'Conversation', Icon: MessagesSquare },
  { id: 'vision', label: 'Vision', Icon: Eye },
  { id: 'audio', label: 'Audio', Icon: AudioLines },
  { id: 'research', label: 'Research', Icon: FlaskConical },
] as const;

export function DeploymentName({
  deployment,
}: {
  deployment: Pick<Deployment, 'name' | 'icon'>;
}) {
  const choice = icons.find(({ id }) => id !== null && id === deployment.icon);
  if (!choice) return deployment.name;
  const { Icon } = choice;
  return (
    <span className="inline-flex min-w-0 items-baseline gap-2">
      <Icon
        aria-hidden="true"
        data-deployment-icon={choice.id}
        className="size-[.85em] shrink-0 translate-y-[.1em] text-muted-foreground"
      />
      <span className="min-w-0 break-words">{deployment.name}</span>
    </span>
  );
}

export function DeploymentIconSettings({
  deployment,
  saved,
}: {
  deployment: Deployment;
  saved: () => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const choice = icons.find(({ id }) => id === deployment.icon) ?? icons[0];
  const revision = deployment.appearance_revision ?? 0;
  async function saveIcon(icon: (typeof icons)[number]['id']) {
    setPending(true);
    setError('');
    try {
      await api(`/api/deployments/${deployment.id}/appearance`, {
        icon,
        revision,
      });
    } catch (e) {
      setError(message(e));
    } finally {
      saved();
      setPending(false);
    }
  }

  return (
    <SettingsSection
      name="deployment-appearance"
      title="Deployment icon"
      description="Optional. Changing the icon does not reload the model."
      className="mb-4"
      collapsible
      defaultOpen={false}
      summary={<span className="muted">{choice.label}</span>}
    >
      <div
        role="group"
        aria-label="Choose deployment icon"
        aria-busy={pending}
        className="flex flex-wrap gap-2"
      >
        {icons.map(({ id, label, Icon }) => (
          <Button
            key={id ?? 'default'}
            type="button"
            variant={id === choice.id ? 'secondary' : 'outline'}
            aria-pressed={id === choice.id}
            aria-disabled={pending}
            onClick={() => {
              if (!pending && id !== choice.id) void saveIcon(id);
            }}
          >
            <Icon aria-hidden="true" />
            {label}
          </Button>
        ))}
      </div>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
    </SettingsSection>
  );
}
