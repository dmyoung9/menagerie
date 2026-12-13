import { useState } from 'react';
import {
  AudioLines,
  BookOpen,
  Bot,
  Check,
  Compass,
  FlaskConical,
  Image,
  MessagesSquare,
  PenTool,
  Puzzle,
  Server,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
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
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { api, message } from '../ui';
import type { Deployment } from '../types';

const icons = [
  { id: 'deployment', label: 'Deployment', Icon: Server },
  { id: 'conversation', label: 'Chat bubbles', Icon: MessagesSquare },
  { id: 'vision', label: 'Image', Icon: Image },
  { id: 'audio', label: 'Waveform', Icon: AudioLines },
  { id: 'pen', label: 'Pen nib', Icon: PenTool },
  { id: 'book', label: 'Open book', Icon: BookOpen },
  { id: 'research', label: 'Flask', Icon: FlaskConical },
  { id: 'compass', label: 'Compass', Icon: Compass },
  { id: 'robot', label: 'Robot', Icon: Bot },
  { id: 'puzzle', label: 'Puzzle piece', Icon: Puzzle },
  { id: 'code', label: 'Terminal', Icon: Terminal },
  { id: 'sparkles', label: 'Sparkles', Icon: Sparkles },
] as const;

const colors = [
  { id: null, label: 'White', hex: '#ffffff', check: 'black' },
  { id: 'red', label: 'Red', hex: '#f87171', check: 'black' },
  { id: 'orange', label: 'Orange', hex: '#fb923c', check: 'black' },
  { id: 'yellow', label: 'Yellow', hex: '#facc15', check: 'black' },
  { id: 'green', label: 'Green', hex: '#4ade80', check: 'black' },
  { id: 'blue', label: 'Blue', hex: '#60a5fa', check: 'black' },
  { id: 'purple', label: 'Purple', hex: '#c084fc', check: 'black' },
  { id: 'dark-gray', label: 'Dark gray', hex: '#606774', check: 'white' },
  { id: 'dark-red', label: 'Dark red', hex: '#b52e43', check: 'white' },
  { id: 'dark-orange', label: 'Dark orange', hex: '#a84310', check: 'white' },
  { id: 'dark-yellow', label: 'Dark yellow', hex: '#8e6313', check: 'white' },
  { id: 'dark-green', label: 'Dark green', hex: '#18734a', check: 'white' },
  { id: 'dark-blue', label: 'Dark blue', hex: '#2453ad', check: 'white' },
  { id: 'dark-purple', label: 'Dark purple', hex: '#7542a3', check: 'white' },
] as const;

const legacyColors: Record<string, string> = {
  teal: 'green',
  lime: 'green',
  amber: 'yellow',
  rose: 'red',
  violet: 'purple',
};

function selectedColor(id?: string | null) {
  const resolved =
    id && Object.hasOwn(legacyColors, id) ? legacyColors[id] : (id ?? null);
  return colors.find((choice) => choice.id === resolved) ?? colors[0];
}

type Appearance = Pick<Deployment, 'name' | 'icon' | 'icon_color'>;

function selectedIcon(icon: Appearance['icon']) {
  const id = icon === 'orbit' ? 'code' : icon;
  return icons.find((choice) => choice.id === id) ?? icons[0];
}

function DeploymentGlyph({
  deployment,
  preview = false,
}: {
  deployment: Appearance;
  preview?: boolean;
}) {
  const choice = selectedIcon(deployment.icon);
  if (choice.id === 'deployment' && !deployment.icon_color && !preview)
    return null;
  const color = selectedColor(deployment.icon_color);
  const Glyph = choice.Icon;
  return (
    <Glyph
      aria-hidden="true"
      data-deployment-icon={choice.id}
      data-deployment-icon-color={color.id ?? 'white'}
      style={{ color: color.hex }}
      className={cn(
        'shrink-0',
        preview ? 'size-5' : 'size-[.85em] translate-y-[.1em]',
      )}
    />
  );
}

/** Card identity: keep the existing neutral icon when no appearance is set. */
export function DeploymentCardGlyph({
  deployment,
}: {
  deployment: Appearance;
}) {
  if (
    selectedIcon(deployment.icon).id === 'deployment' &&
    !deployment.icon_color
  )
    return <Server aria-hidden="true" />;
  return <DeploymentGlyph deployment={deployment} preview />;
}

export function DeploymentName({ deployment }: { deployment: Appearance }) {
  if (
    selectedIcon(deployment.icon).id === 'deployment' &&
    !deployment.icon_color
  )
    return deployment.name;
  return (
    <span className="inline-flex min-w-0 items-baseline gap-2">
      <DeploymentGlyph deployment={deployment} />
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
  const mobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const [icon, setIcon] = useState<string>('deployment');
  const [color, setColor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const currentColor = selectedColor(deployment.icon_color).id;
  const currentIcon = selectedIcon(deployment.icon).id;
  const changed = icon !== currentIcon || color !== currentColor;

  function changeOpen(next: boolean) {
    if (pending) return;
    if (next) {
      setIcon(currentIcon);
      setColor(currentColor);
      setRevision(deployment.appearance_revision ?? 0);
      setError('');
    }
    setOpen(next);
  }

  async function saveAppearance() {
    setPending(true);
    setError('');
    try {
      await api(`/api/deployments/${deployment.id}/appearance`, {
        icon: icon === 'deployment' && !color ? null : icon,
        icon_color: color,
        revision,
      });
      setOpen(false);
    } catch (e) {
      setError(message(e));
    } finally {
      setPending(false);
      saved();
    }
  }

  return (
    <Drawer
      open={open}
      onOpenChange={changeOpen}
      swipeDirection={mobile ? 'down' : 'right'}
    >
      <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border p-4">
        <div className="min-w-0">
          <h2 className="font-medium">Deployment appearance</h2>
          <p className="text-xs text-muted-foreground">
            Customize the icon without reloading the model.
          </p>
        </div>
        <DrawerTrigger render={<Button type="button" variant="outline" />}>
          <DeploymentGlyph deployment={deployment} preview /> Edit appearance
        </DrawerTrigger>
      </div>
      <DrawerContent>
        <DrawerHeader className="relative pr-14">
          <DrawerTitle>Appearance</DrawerTitle>
          <DrawerDescription>
            Preview the deployment icon and color.
          </DrawerDescription>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Close appearance"
            className="absolute top-3 right-3"
            disabled={pending}
            onClick={() => changeOpen(false)}
          >
            <X />
          </Button>
        </DrawerHeader>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-4 sm:p-5">
          <div
            className="flex min-w-0 items-center gap-3 rounded-lg border bg-background p-3"
            aria-label="Deployment preview"
          >
            <div className="grid size-10 shrink-0 place-items-center rounded-md bg-muted">
              <DeploymentGlyph
                deployment={{ name: deployment.name, icon, icon_color: color }}
                preview
              />
            </div>
            <span className="min-w-0 break-words text-sm font-semibold">
              {deployment.name}
            </span>
          </div>
          <div role="group" aria-label="Icon">
            <p className="mb-2 text-sm font-medium">Icon</p>
            <div className="grid grid-cols-4 gap-2">
              {icons.map(({ id, label, Icon }) => (
                <Button
                  key={id}
                  type="button"
                  variant={icon === id ? 'secondary' : 'outline'}
                  aria-label={label}
                  aria-pressed={icon === id}
                  disabled={pending}
                  className={cn(
                    'relative h-11 w-full px-0',
                    icon === id && 'ring-1 ring-primary',
                  )}
                  onClick={() => setIcon(id)}
                >
                  <Icon aria-hidden="true" className="size-5" />
                  {icon === id && (
                    <Check
                      aria-hidden="true"
                      className="absolute top-0.5 right-0.5 size-3"
                    />
                  )}
                </Button>
              ))}
            </div>
          </div>
          <div role="group" aria-label="Color">
            <p className="mb-2 text-sm font-medium">Color</p>
            <div className="grid grid-cols-7 gap-1">
              {colors.map((choice) => {
                const selected = color === choice.id;
                return (
                  <button
                    key={choice.id ?? 'white'}
                    type="button"
                    aria-label={choice.label}
                    aria-pressed={selected}
                    disabled={pending}
                    className="grid h-11 w-full place-items-center rounded-md border-2 border-border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                    style={{
                      backgroundColor: choice.hex,
                      color: choice.check,
                      borderColor: selected ? choice.check : undefined,
                    }}
                    onClick={() => setColor(choice.id)}
                  >
                    {selected && (
                      <Check aria-hidden="true" className="size-4" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
        <DrawerFooter className="justify-between px-4 sm:px-5">
          <Button
            type="button"
            variant="outline"
            disabled={pending || (icon === 'deployment' && !color)}
            onClick={() => {
              setIcon('deployment');
              setColor(null);
            }}
          >
            <Server aria-hidden="true" /> Use default
          </Button>
          <Button
            type="button"
            disabled={pending || !changed}
            onClick={() => void saveAppearance()}
          >
            Save appearance
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
