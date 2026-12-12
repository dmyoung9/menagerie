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
  Orbit,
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
  { id: 'code', label: 'Terminal', Icon: Terminal },
  { id: 'conversation', label: 'Chat bubbles', Icon: MessagesSquare },
  { id: 'vision', label: 'Image', Icon: Image },
  { id: 'audio', label: 'Waveform', Icon: AudioLines },
  { id: 'pen', label: 'Pen nib', Icon: PenTool },
  { id: 'book', label: 'Open book', Icon: BookOpen },
  { id: 'research', label: 'Flask', Icon: FlaskConical },
  { id: 'compass', label: 'Compass', Icon: Compass },
  { id: 'robot', label: 'Robot', Icon: Bot },
  { id: 'puzzle', label: 'Puzzle piece', Icon: Puzzle },
  { id: 'orbit', label: 'Orbit', Icon: Orbit },
  { id: 'sparkles', label: 'Sparkles', Icon: Sparkles },
] as const;

const colors = [
  {
    id: 'blue',
    label: 'Blue',
    ink: 'text-blue-700 dark:text-blue-400',
    swatch: 'bg-blue-500',
  },
  {
    id: 'teal',
    label: 'Teal',
    ink: 'text-teal-700 dark:text-teal-400',
    swatch: 'bg-teal-500',
  },
  {
    id: 'lime',
    label: 'Lime',
    ink: 'text-lime-700 dark:text-lime-400',
    swatch: 'bg-lime-500',
  },
  {
    id: 'amber',
    label: 'Amber',
    ink: 'text-amber-700 dark:text-amber-400',
    swatch: 'bg-amber-500',
  },
  {
    id: 'rose',
    label: 'Rose',
    ink: 'text-rose-700 dark:text-rose-400',
    swatch: 'bg-rose-500',
  },
  {
    id: 'violet',
    label: 'Violet',
    ink: 'text-violet-700 dark:text-violet-400',
    swatch: 'bg-violet-500',
  },
] as const;

type Appearance = Pick<Deployment, 'name' | 'icon' | 'icon_color'>;

function DeploymentGlyph({
  deployment,
  preview = false,
}: {
  deployment: Appearance;
  preview?: boolean;
}) {
  const choice = icons.find(({ id }) => id === deployment.icon);
  if (!choice && !preview) return null;
  const color = choice && colors.find(({ id }) => id === deployment.icon_color);
  const Glyph = choice?.Icon ?? Server;
  return (
    <Glyph
      aria-hidden="true"
      data-deployment-icon={choice?.id}
      data-deployment-icon-color={color ? color.id : undefined}
      className={cn(
        'shrink-0',
        preview ? 'size-5' : 'size-[.85em] translate-y-[.1em]',
        color ? color.ink : 'text-muted-foreground',
      )}
    />
  );
}

export function DeploymentName({ deployment }: { deployment: Appearance }) {
  if (!icons.some(({ id }) => id === deployment.icon)) return deployment.name;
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
  const [icon, setIcon] = useState<string | null>(null);
  const [color, setColor] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const currentColor = deployment.icon_color ?? null;
  const currentIcon = deployment.icon ?? null;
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
        icon,
        icon_color: icon ? color : null,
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
            <div className="grid grid-cols-6 gap-1.5">
              {colors.map((choice) => (
                <Button
                  key={choice.id}
                  type="button"
                  variant={color === choice.id ? 'secondary' : 'outline'}
                  aria-label={choice.label}
                  aria-pressed={color === choice.id}
                  disabled={pending}
                  className={cn(
                    'h-11 w-full px-0',
                    color === choice.id && 'ring-1 ring-primary',
                  )}
                  onClick={() => setColor(choice.id)}
                >
                  <span
                    className={cn(
                      'grid size-5 place-items-center rounded-full text-black',
                      choice.swatch,
                    )}
                  >
                    {color === choice.id && (
                      <Check aria-hidden="true" className="size-3.5" />
                    )}
                  </span>
                </Button>
              ))}
            </div>
          </div>
          {!icon && color && (
            <p className="text-muted-foreground">
              Choose an icon to use this color.
            </p>
          )}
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
            disabled={pending || (!icon && !color)}
            onClick={() => {
              setIcon(null);
              setColor(null);
            }}
          >
            <Server aria-hidden="true" /> Use default
          </Button>
          <Button
            type="button"
            disabled={pending || !changed || (!icon && !!color)}
            onClick={() => void saveAppearance()}
          >
            Save appearance
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
